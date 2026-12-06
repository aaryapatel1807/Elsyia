"""
Piper TTS Provider

Text-to-speech using Piper (fast, local, neural TTS — no API key, runs on
CPU). Piper distributes voices as separate `.onnx` model + `.onnx.json`
config file pairs that must be downloaded once and placed in
PIPER_MODELS_DIR (see app.core.config.Settings.PIPER_MODELS_DIR); Piper
itself is not bundled with model weights.
"""

import asyncio
import io
import re
import wave
from pathlib import Path
from typing import AsyncGenerator, AsyncIterable

from app.core import TTSError, get_logger
from app.services.voice.base import TTSProvider

logger = get_logger("voice.piper")

# A sentence ends on terminal punctuation (or a newline). Soft breaks
# (comma / semicolon / colon) are only used when a sentence runs past
# the chunk limit, so natural phrasing stays intact.
_SENTENCE_END = re.compile(r"([.!?…]+)(?=\s|$)")
_SOFT_BREAK = re.compile(r"([,;:]+)\s+")


def _split_sentences(text: str) -> list[str]:
    """Split text into sentences, keeping the punctuation attached."""
    sentences: list[str] = []
    start = 0
    for match in _SENTENCE_END.finditer(text):
        end = match.end()
        piece = text[start:end].strip()
        if piece:
            sentences.append(piece)
        start = end
    tail = text[start:].strip()
    if tail:
        sentences.append(tail)
    return sentences


def _hard_split_long(text: str, max_chars: int) -> list[str]:
    """Split an over-long sentence at word boundaries (<= max_chars each)."""
    words = text.split()
    if not words:
        return []
    chunks: list[str] = []
    current = words[0]
    for word in words[1:]:
        if len(current) + 1 + len(word) > max_chars:
            chunks.append(current)
            current = word
        else:
            current += " " + word
    chunks.append(current)
    return chunks


def split_speakable_chunks(text: str, max_chars: int = 140) -> list[str]:
    """
    Split finished text into speakable chunks.

    Each chunk is one sentence (or part of an over-long sentence),
    short enough that Piper synthesizes it fast — the first chunk can
    start playing while the LLM is still generating the rest.
    """
    chunks: list[str] = []
    for sentence in _split_sentences(text):
        if len(sentence) <= max_chars:
            chunks.append(sentence)
        else:
            chunks.extend(_hard_split_long(sentence, max_chars))
    return chunks


def _extract_ready_chunks(buffer: str, max_chars: int) -> tuple[list[str], str]:
    """
    Pull complete chunks out of a streaming buffer.

    A sentence is "ready" once its terminal punctuation has arrived;
    the trailing partial sentence stays buffered until it completes
    (or grows past ``max_chars``, when it is force-split at a word
    boundary so speech never stalls waiting for a period).
    """
    sentences = _split_sentences(buffer)
    if not sentences:
        return [], buffer
    # The last sentence is only complete if the buffer ends with
    # terminal punctuation after it.
    last = sentences[-1]
    complete = sentences[:-1]
    stripped = buffer.rstrip()
    ends_with_terminal = bool(stripped) and stripped[-1] in ".!?…"
    if ends_with_terminal:
        complete = sentences
        remainder = ""
    else:
        # Remainder must be the RAW tail of the buffer, not the stripped
        # sentence: _split_sentences strips the tail, and the space at
        # the end of a token ("Hello ") would be lost when the next token
        # ("world. ") arrives — "Helloworld.".
        idx = buffer.rfind(last)
        remainder = buffer[idx:] if idx >= 0 else last
    ready: list[str] = []
    for sentence in complete:
        if len(sentence) <= max_chars:
            ready.append(sentence)
        else:
            ready.extend(_hard_split_long(sentence, max_chars))
    if not ends_with_terminal and len(remainder) > max_chars:
        # Force-split the over-long partial sentence; keep the tail.
        parts = _hard_split_long(remainder, max_chars)
        ready.extend(parts[:-1])
        remainder = parts[-1]
    return ready, remainder



class PiperTTSProvider(TTSProvider):
    """
    TTS provider backed by Piper.

    Synthesis is CPU-bound and synchronous under the hood, so it's run in
    a thread. :meth:`synthesize_stream` chunks an incoming token stream
    into sentences and yields one complete WAV per chunk, so playback of
    the first sentence can start while the LLM is still generating the
    rest of the reply.
    """

    def __init__(self, voice: str, models_dir: str, speed: float = 1.0) -> None:
        self._voice_name = voice
        self._models_dir = Path(models_dir)
        self._speed = speed
        self._voice = None  # lazy-loaded on first use
        self._load_lock = asyncio.Lock()

    async def _load_voice(self):
        async with self._load_lock:
            if self._voice is None:
                try:
                    from piper import PiperVoice
                except ImportError as exc:
                    raise TTSError(
                        "piper-tts is not installed. Run `pip install piper-tts` "
                        "(or `uv sync`) in the backend environment."
                    ) from exc

                model_path = self._models_dir / f"{self._voice_name}.onnx"
                config_path = self._models_dir / f"{self._voice_name}.onnx.json"
                if not model_path.exists() or not config_path.exists():
                    logger.info(
                        "Piper voice '%s' not found in %s — downloading (first run)…",
                        self._voice_name,
                        self._models_dir,
                    )
                    try:
                        await asyncio.to_thread(self._download_voice_files, model_path, config_path)
                    except Exception as exc:
                        raise TTSError(
                            f"Piper voice files not found for '{self._voice_name}' in "
                            f"{self._models_dir}, and the automatic download failed "
                            f"({exc}). Download the .onnx and .onnx.json pair from "
                            "the Piper voices repo and place them there."
                        ) from exc

                logger.info(f"Loading Piper voice '{self._voice_name}' from {self._models_dir}")
                self._voice = PiperVoice.load(str(model_path), config_path=str(config_path))
        return self._voice

    def _download_voice_files(self, model_path: Path, config_path: Path) -> None:
        """Download a Piper voice pair from the official voices repo (HuggingFace).

        Voice names look like ``en_US-lessac-medium`` which maps to
        ``…/en/en_US/lessac/medium/en_US-lessac-medium.onnx``. Runs in a
        worker thread; raises on any failure.
        """
        import urllib.request

        parts = self._voice_name.split("-")
        if len(parts) != 3:
            raise TTSError(
                f"Cannot derive a download URL from voice name '{self._voice_name}' "
                "(expected e.g. en_US-lessac-medium)."
            )
        lang_region, name, quality = parts
        lang = lang_region.split("_")[0].lower()
        base = (
            "https://huggingface.co/rhasspy/piper-voices/resolve/main"
            f"/{lang}/{lang_region}/{name}/{quality}"
        )
        self._models_dir.mkdir(parents=True, exist_ok=True)
        for dest, url in (
            (model_path, f"{base}/{self._voice_name}.onnx"),
            (config_path, f"{base}/{self._voice_name}.onnx.json"),
        ):
            if dest.exists():
                continue
            logger.info("Downloading Piper voice file %s …", url)
            req = urllib.request.Request(url, headers={"User-Agent": "elsyia-voice-setup"})
            with urllib.request.urlopen(req, timeout=180) as resp, open(dest, "wb") as fh:
                fh.write(resp.read())
            logger.info("Saved %s", dest)

    async def warmup(self) -> None:
        """Load the Piper voice model without synthesizing user text."""
        await self._load_voice()

    async def synthesize(self, text: str) -> AsyncGenerator[bytes, None]:
        """Synthesize text to a single WAV byte payload."""
        if not text.strip():
            raise TTSError("No text provided to synthesize.")

        voice = await self._load_voice()
        loop = asyncio.get_running_loop()
        try:
            wav_bytes = await loop.run_in_executor(None, self._synthesize_sync, voice, text)
        except TTSError:
            raise
        except Exception as exc:
            logger.error(f"Piper synthesis failed: {exc}")
            raise TTSError(f"Synthesis failed: {exc}") from exc

        yield wav_bytes

    async def synthesize_stream(
        self, text_stream: AsyncIterable[str], chunk_chars: int = 140
    ) -> AsyncGenerator[bytes, None]:
        """
        Synthesize a streaming token flow to WAV chunks, as they complete.

        Tokens are accumulated until a full sentence (or ``chunk_chars``
        of text) is ready, then that chunk alone is synthesized — so the
        first words are speakable long before the LLM finishes. Each
        yield is one complete, independently playable WAV file.
        """
        if chunk_chars < 20:
            raise TTSError("chunk_chars must be at least 20.")
        voice = await self._load_voice()
        loop = asyncio.get_running_loop()
        buffer = ""
        try:
            async for token in text_stream:
                if not token:
                    continue
                buffer += token
                ready, buffer = _extract_ready_chunks(buffer, chunk_chars)
                for chunk in ready:
                    wav_bytes = await loop.run_in_executor(
                        None, self._synthesize_sync, voice, chunk
                    )
                    yield wav_bytes
            if buffer.strip():
                for chunk in split_speakable_chunks(buffer, chunk_chars):
                    wav_bytes = await loop.run_in_executor(
                        None, self._synthesize_sync, voice, chunk
                    )
                    yield wav_bytes
        except TTSError:
            raise
        except Exception as exc:
            logger.error(f"Piper streaming synthesis failed: {exc}")
            raise TTSError(f"Synthesis failed: {exc}") from exc

    def _synthesize_sync(self, voice, text: str) -> bytes:
        from piper import SynthesisConfig

        syn_config = SynthesisConfig(length_scale=1.0 / self._speed)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            voice.synthesize_wav(text, wav_file, syn_config=syn_config)
        return buffer.getvalue()
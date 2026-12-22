"""
Whisper STT Provider

Speech-to-text using faster-whisper (CTranslate2-based Whisper inference —
significantly faster and lighter than the reference openai-whisper
implementation, and runs fine on CPU, which matters for a ₹0-budget
desktop app with no guaranteed GPU).
"""

import asyncio
import io
from typing import Optional

from app.core import STTError, get_logger
from app.services.voice.base import STTProvider

logger = get_logger("voice.whisper")


def _patch_pyav_open() -> None:
    """Compat shim: PyAV 19 removed ``metadata_errors`` from av.open(),
    but faster-whisper 1.2.1 still passes it, so every transcription
    dies with ``open() got an unexpected keyword argument
    'metadata_errors'``. Strip the kwarg when the installed PyAV
    doesn't accept it. No-op on PyAV < 19 (also pinned in pyproject).
    """
    try:
        import inspect

        import av
    except Exception:
        return
    try:
        if "metadata_errors" in inspect.signature(av.open).parameters:
            return
    except (ValueError, TypeError):
        pass  # builtin without signature (PyAV 19) — patch anyway
    if getattr(av.open, "_elsyia_patched", False):
        return
    _orig_open = av.open

    def _open(*args, **kwargs):
        kwargs.pop("metadata_errors", None)
        return _orig_open(*args, **kwargs)

    _open._elsyia_patched = True  # type: ignore[attr-defined]
    av.open = _open
    logger.info("Patched av.open for PyAV 19 (metadata_errors removed upstream)")


class WhisperSTTProvider(STTProvider):
    """
    STT provider backed by faster-whisper.

    The model is loaded once and reused across requests — model load is
    the expensive part (seconds), actual transcription of a few seconds
    of push-to-talk audio is fast.
    """

    def __init__(self, model_size: str = "base", device: str = "cpu", compute_type: str = "int8", beam_size: int = 1) -> None:
        self._model_size = model_size
        self._device = device
        self._compute_type = compute_type
        self._beam_size = beam_size
        self._model = None  # lazy-loaded on first use
        self._load_lock = asyncio.Lock()

    async def _load_model(self):
        async with self._load_lock:
            if self._model is None:
                _patch_pyav_open()
                try:
                    from faster_whisper import WhisperModel
                except ImportError as exc:
                    raise STTError(
                        "faster-whisper is not installed. Run `pip install faster-whisper` "
                        "(or `uv sync`) in the backend environment."
                    ) from exc

                logger.info(
                    f"Loading Whisper model '{self._model_size}' "
                    f"(device={self._device}, compute_type={self._compute_type})"
                )
                self._model = WhisperModel(
                    self._model_size,
                    device=self._device,
                    compute_type=self._compute_type,
                )
        return self._model

    async def warmup(self) -> None:
        """Load the Whisper model without transcribing user audio."""
        await self._load_model()

    async def transcribe(
        self, audio_bytes: bytes, language: Optional[str] = None, auto_detect: bool = False
    ) -> str:
        """
        Transcribe audio bytes (WAV) to text.

        faster-whisper's transcribe() is synchronous/CPU-bound, so it runs
        in a thread to avoid blocking the event loop.

        ``auto_detect=True`` lets faster-whisper detect the language
        (Hindi, English, Hinglish, …) instead of forcing English — use it
        for live conversation, where the VAD has already gated the audio
        to real speech. The default (``auto_detect=False``) still forces
        English, because bare noise can otherwise be hallucinated as
        another language.
        """
        if not audio_bytes:
            raise STTError("No audio data provided.")

        model = await self._load_model()
        loop = asyncio.get_running_loop()
        try:
            return await loop.run_in_executor(
                None, self._transcribe_sync, model, audio_bytes, language, auto_detect
            )
        except STTError:
            raise
        except Exception as exc:
            logger.error(f"Whisper transcription failed: {exc}")
            raise STTError(f"Transcription failed: {exc}") from exc

    def _transcribe_sync(self, model, audio_bytes: bytes, language: Optional[str], auto_detect: bool = False) -> str:
        logger.info(f"Whisper input: {len(audio_bytes)} bytes audio data")

        # Force English if no language is specified to prevent noise from
        # being hallucinated as Welsh, Urdu, etc. — unless the caller
        # asked for auto-detection (live mode: VAD-gated real speech).
        if not language and not auto_detect:
            language = "en"

        segments, info = model.transcribe(
            io.BytesIO(audio_bytes),
            language=language,
            vad_filter=True,
            condition_on_previous_text=False,
            beam_size=self._beam_size,
        )

        text = " ".join(segment.text.strip() for segment in segments).strip()
        logger.info(f"Whisper output: '{text}' (length={len(text)}), duration={info.duration:.2f}s, language={info.language}")
        return text

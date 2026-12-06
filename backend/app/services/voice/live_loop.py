"""
Live conversation session — one continuous voice call.

State machine (mic stays open for the whole session):

    LISTENING --(VAD: silence ends a turn)--> THINKING --(first audio)--> SPEAKING
        ^                                                              |
        +------------------- barge-in (user speaks over Elysia) ------+
        +------------------- reply finished --------------------------+

The session owns one WebSocket conversation: binary frames in are
16 kHz mono PCM16 mic audio, events out are JSON dicts (transcript,
tokens, state) or raw WAV bytes (one playable chunk per sentence).

Barge-in works two ways: the server's own VAD watches the mic while
Elysia speaks, and the frontend may also send an explicit
``{"type": "barge_in"}`` when its local energy detector fires. Either
way the in-flight LLM/TTS work is cancelled and the mic is listening
again — the user never has to wait for Elysia to finish.

Session memory: every turn goes through ``ElsyiaLoop.handle_text_stream``
with one conversation id, so the whole call shares history (and the
same tool routing as the turn-based mode).
"""

from __future__ import annotations

import asyncio
import json
from enum import Enum
from typing import Any, Optional
from uuid import UUID

from app.core import get_logger, get_settings
from app.services.elsyia.loop import ElsyiaLoop
from app.services.voice.base import STTProvider, TTSProvider
from app.services.voice.vad import (
    FRAME_BYTES,
    SpeechStarted,
    TurnEnded,
    VadConfig,
    VadTurnDetector,
    pcm_to_wav,
)

logger = get_logger("voice.live")


class LiveState(str, Enum):
    LISTENING = "listening"
    THINKING = "thinking"
    SPEAKING = "speaking"
    ENDED = "ended"


# Affirmations that confirm a pending tool action in live mode
# (the turn-based overlay has a confirm button; voice has "yes").
_AFFIRMATIONS = {
    "yes", "yeah", "yep", "ok", "okay", "sure", "do it", "confirm",
    "haan", "ha", "haa", "theek hai", "kar do", "yes please",
}


def resolve_live_provider(settings) -> Optional[str]:
    """
    Pick the live conversation brain.

    ``LIVE_PROVIDER=auto`` (default): Nemotron cloud brain when an
    NVIDIA key is configured, otherwise the local Ollama model.
    Any other value names the provider directly.
    """
    pref = (getattr(settings, "LIVE_PROVIDER", "auto") or "auto").lower()
    if pref == "auto":
        return "nemotron" if (settings.NVIDIA_API_KEY or "").strip() else None
    if pref in ("nemotron", "ollama", "gemini", "openrouter"):
        return pref
    logger.warning("Unknown LIVE_PROVIDER %r, using default", pref)
    return None


class LiveSession:
    """
    One live voice conversation.

    Constructed per WebSocket connection. Feed mic audio with
    :meth:`feed_audio`, read events from :attr:`events`, interrupt
    with :meth:`barge_in`, end with :meth:`close`.
    """

    def __init__(
        self,
        stt: STTProvider,
        tts: TTSProvider,
        loop: ElsyiaLoop,
        settings=None,
        conversation_id: Optional[UUID] = None,
        provider: Optional[str] = None,
        vad_config: Optional[VadConfig] = None,
        tts_chunk_chars: Optional[int] = None,
        auto_detect: Optional[bool] = None,
    ) -> None:
        settings = settings or get_settings()
        self._stt = stt
        self._tts = tts
        self._loop = loop
        self._settings = settings
        self._conversation_id = conversation_id
        self._provider = provider if provider is not None else resolve_live_provider(settings)
        self._auto_detect = (
            settings.LIVE_STT_AUTO_DETECT if auto_detect is None else auto_detect
        )
        self._tts_chunk_chars = (
            settings.LIVE_TTS_CHUNK_CHARS if tts_chunk_chars is None else tts_chunk_chars
        )
        self._vad = VadTurnDetector(vad_config or VadConfig(
            threshold_rms=settings.LIVE_VAD_THRESHOLD_RMS,
            noise_factor=settings.LIVE_VAD_NOISE_FACTOR,
            min_speech_ms=settings.LIVE_VAD_MIN_SPEECH_MS,
            silence_ms=settings.LIVE_VAD_SILENCE_MS,
            max_turn_ms=settings.LIVE_VAD_MAX_TURN_MS,
            preroll_ms=settings.LIVE_VAD_PREROLL_MS,
        ))
        # Barge-in detector: same algorithm, stricter — sustained speech
        # at a higher threshold, so Elysia's own voice (mostly removed by
        # the mic's echo cancellation) doesn't interrupt her.
        self._barge_vad = VadTurnDetector(VadConfig(
            threshold_rms=settings.LIVE_VAD_THRESHOLD_RMS
            * settings.LIVE_BARGE_IN_THRESHOLD_MULT,
            noise_factor=settings.LIVE_VAD_NOISE_FACTOR,
            min_speech_ms=settings.LIVE_BARGE_IN_MIN_SPEECH_MS,
            silence_ms=settings.LIVE_VAD_SILENCE_MS,
            max_turn_ms=settings.LIVE_VAD_MAX_TURN_MS,
            preroll_ms=0,
        ))
        self._state = LiveState.LISTENING
        self._frame_buf = bytearray()
        self._turn_task: Optional[asyncio.Task] = None
        self._pending_confirm: Optional[str] = None
        self.events: asyncio.Queue[dict | bytes] = asyncio.Queue()

    # -- public API ----------------------------------------------------
    @property
    def state(self) -> LiveState:
        return self._state

    @property
    def conversation_id(self) -> Optional[UUID]:
        return self._conversation_id

    def set_conversation_id(self, conversation_id: UUID) -> None:
        """Resume an existing conversation instead of starting a new one."""
        self._conversation_id = conversation_id

    def set_provider(self, provider: Optional[str]) -> None:
        """Override the brain mid-call ('nemotron' / 'ollama' / ...)."""
        if provider in ("nemotron", "ollama", "gemini", "openrouter"):
            self._provider = provider
        elif provider == "auto":
            self._provider = resolve_live_provider(self._settings)

    async def feed_audio(self, pcm: bytes) -> None:
        """Feed raw mic audio (16 kHz mono PCM16, any chunk size)."""
        if self._state == LiveState.ENDED or not pcm:
            return
        self._frame_buf += pcm
        while len(self._frame_buf) >= FRAME_BYTES:
            frame = bytes(self._frame_buf[:FRAME_BYTES])
            del self._frame_buf[:FRAME_BYTES]
            if self._state == LiveState.LISTENING:
                for event in self._vad.feed(frame):
                    if isinstance(event, SpeechStarted):
                        await self._emit({"type": "speech_started"})
                    elif isinstance(event, TurnEnded):
                        self._start_turn(event.audio)
            else:
                # Thinking or speaking: any sustained speech is a barge-in.
                for event in self._barge_vad.feed(frame):
                    if isinstance(event, SpeechStarted):
                        await self.barge_in()
                        break

    async def barge_in(self) -> None:
        """Interrupt Elysia mid-reply and go back to listening."""
        if self._state == LiveState.ENDED:
            return
        if self._turn_task is not None and not self._turn_task.done():
            self._turn_task.cancel()
            try:
                await self._turn_task
            except asyncio.CancelledError:
                pass
            self._turn_task = None
        self._vad.reset()
        self._barge_vad.reset()
        self._set_state(LiveState.LISTENING)

    async def close(self) -> None:
        """End the session (WebSocket disconnect)."""
        # ENDED first: the cancelled turn's finally must not flip the
        # state back to LISTENING after we have torn down.
        self._set_state(LiveState.ENDED)
        if self._turn_task is not None and not self._turn_task.done():
            self._turn_task.cancel()
            try:
                await self._turn_task
            except asyncio.CancelledError:
                pass
            self._turn_task = None

    # -- internals -----------------------------------------------------
    def _set_state(self, state: LiveState) -> None:
        if self._state == state:
            return
        self._state = state
        self.events.put_nowait({"type": "state", "state": state.value})

    async def _emit(self, event: dict) -> None:
        self.events.put_nowait(event)

    async def _emit_bytes(self, data: bytes) -> None:
        self.events.put_nowait(data)

    def _start_turn(self, pcm: bytes) -> None:
        if self._turn_task is not None and not self._turn_task.done():
            logger.debug("Live turn ignored: a turn is already running")
            return
        self._turn_task = asyncio.create_task(self._run_turn(pcm))

    async def _run_turn(self, pcm: bytes) -> None:
        try:
            self._set_state(LiveState.THINKING)
            wav = pcm_to_wav(pcm)
            transcript = await self._stt.transcribe(wav, auto_detect=self._auto_detect)
            transcript = (transcript or "").strip()
            if not transcript:
                await self._emit({"type": "no_speech"})
                return
            await self._emit({"type": "transcript", "text": transcript})

            confirmed: set[str] = set()
            if self._pending_confirm and transcript.lower().strip() in _AFFIRMATIONS:
                confirmed.add(self._pending_confirm)
            self._pending_confirm = None

            tokens_seen = 0
            done: dict[str, Any] = {}

            async def token_stream():
                nonlocal tokens_seen, done
                async for ev in self._loop.handle_text_stream(
                    transcript,
                    conversation_id=self._conversation_id,
                    confirmed=confirmed,
                    provider=self._provider,
                ):
                    if ev["type"] == "token":
                        tokens_seen += 1
                        await self._emit({"type": "token", "text": ev["text"]})
                        yield ev["text"]
                    elif ev["type"] == "done":
                        done = ev
                        if ev.get("conversation_id"):
                            try:
                                self._conversation_id = UUID(ev["conversation_id"])
                            except ValueError:
                                pass

            # Tokens stream into chunked TTS: the first sentence starts
            # speaking while the LLM is still generating the rest.
            async for wav_bytes in self._tts.synthesize_stream(
                token_stream(), chunk_chars=self._tts_chunk_chars
            ):
                self._set_state(LiveState.SPEAKING)
                await self._emit_bytes(wav_bytes)

            reply = (done.get("reply") or "").strip()
            if tokens_seen == 0 and reply:
                # Tool-routed turn: no tokens were streamed, so speak the
                # short tool reply in one go.
                async for wav_bytes in self._tts.synthesize(reply):
                    self._set_state(LiveState.SPEAKING)
                    await self._emit_bytes(wav_bytes)

            for action in done.get("actions") or []:
                if action.get("confirmation_required"):
                    self._pending_confirm = action.get("tool")
                    break

            await self._emit({
                "type": "reply_done",
                "reply": reply,
                "intent": done.get("intent", "none"),
            })
        except asyncio.CancelledError:
            # Barge-in: the turn task was cancelled mid-flight.
            await self._emit({"type": "interrupted"})
            raise
        except Exception as exc:  # noqa: BLE001 — the call must survive
            logger.error("Live turn failed: %s", exc)
            await self._emit({"type": "error", "error": str(exc)})
        finally:
            if self._state != LiveState.ENDED:
                self._set_state(LiveState.LISTENING)
            self._turn_task = None


def live_event_json(event: dict) -> str:
    """Serialize a live event dict for the WebSocket (stable key order)."""
    return json.dumps(event)

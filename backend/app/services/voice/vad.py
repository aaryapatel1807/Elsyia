"""
Voice Activity Detection for live conversation.

Pure-Python, dependency-free turn detection over 16 kHz mono PCM16
audio. The live loop feeds it 20 ms frames straight from the mic; it
decides when the user has started speaking and when they have stopped
long enough that the turn is over.

Why not faster-whisper's own VAD here: faster-whisper can only run
VAD over a complete clip, which forces "record first, decide later".
A live call needs the decision *while* audio is still arriving, so
this detector works frame-by-frame with an adaptive noise floor.

Design:
- RMS energy per 20 ms frame, compared against an adaptive threshold
  (absolute floor, or a multiple of the running noise floor — the
  quieter the room, the more sensitive it gets).
- Speech must persist for ``min_speech_ms`` before it counts (kills
  clicks, coughs, single-frame noise bursts).
- A turn ends after ``silence_ms`` of continuous silence, or when it
  hits ``max_turn_ms`` (a safety cap so one long monologue cannot
  grow the buffer forever).
- A short pre-roll (``preroll_ms`` of audio from just before speech
  was detected) is kept so soft word onsets are not clipped.
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass, field

SAMPLE_RATE = 16000
FRAME_MS = 20
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000  # 320 samples
FRAME_BYTES = FRAME_SAMPLES * 2  # int16


@dataclass
class VadConfig:
    """Tuning knobs for turn detection. All times in milliseconds."""

    # RMS energy a frame must exceed to count as speech (int16 scale,
    # where a loud voice is ~2000-10000 and room noise ~100-500).
    threshold_rms: float = 800.0
    # Adaptive part: threshold is max(threshold_rms, noise_floor * factor).
    noise_factor: float = 3.0
    # How fast the noise floor adapts (EMA alpha per frame while idle).
    noise_adapt: float = 0.05
    # Continuous speech needed before a turn starts.
    min_speech_ms: int = 250
    # Continuous silence needed before a turn ends.
    silence_ms: int = 900
    # Hard cap on one turn.
    max_turn_ms: int = 20_000
    # Audio kept from just before speech was detected.
    preroll_ms: int = 200


@dataclass
class SpeechStarted:
    """The user started speaking (fired once per turn)."""


@dataclass
class TurnEnded:
    """The user stopped speaking; ``audio`` is the turn's PCM16 bytes."""

    audio: bytes


VadEvent = SpeechStarted | TurnEnded


def frame_rms(frame: bytes) -> float:
    """RMS energy of one 20 ms PCM16 frame (0.0 for empty frames)."""
    if len(frame) < 2:
        return 0.0
    count = len(frame) // 2
    samples = struct.unpack(f"<{count}h", frame[: count * 2])
    return math.sqrt(sum(s * s for s in samples) / count)


class VadTurnDetector:
    """
    Frame-by-frame turn detector.

    Feed it 20 ms PCM16 frames (16 kHz mono) via :meth:`feed`; it
    returns a list of events (usually empty). Call :meth:`flush` when
    the session ends to close out an in-progress turn.
    """

    def __init__(self, config: VadConfig | None = None) -> None:
        self._cfg = config or VadConfig()
        self._noise_floor = 200.0
        self._speaking = False
        self._speech_frames = 0  # consecutive speech frames
        self._silence_frames = 0  # consecutive silence frames (while speaking)
        self._turn_frames = 0  # frames in the current turn (cap check)
        self._buffer = bytearray()  # audio of the current turn
        # Rolling window of recent frames while idle: the pre-roll plus
        # every frame since suspected speech began. Capped so the whole
        # detection window fits — no onset audio is ever dropped.
        self._pending: list[bytes] = []
        self._pending_max = max(
            1,
            (self._cfg.preroll_ms + self._cfg.min_speech_ms + FRAME_MS - 1)
            // FRAME_MS,
        )

    # -- properties (useful for status/debugging) ---------------------
    @property
    def speaking(self) -> bool:
        return self._speaking

    @property
    def noise_floor(self) -> float:
        return self._noise_floor

    def reset(self) -> None:
        """Drop all state (e.g. after a barge-in)."""
        self._speaking = False
        self._speech_frames = 0
        self._silence_frames = 0
        self._turn_frames = 0
        self._buffer = bytearray()
        self._pending = []

    def _is_speech(self, frame: bytes) -> bool:
        rms = frame_rms(frame)
        threshold = max(self._cfg.threshold_rms, self._noise_floor * self._cfg.noise_factor)
        return rms >= threshold

    def feed(self, frame: bytes) -> list[VadEvent]:
        """Feed one 20 ms PCM16 frame; returns any events it produced."""
        if len(frame) != FRAME_BYTES:
            # Tolerate a short final frame by zero-padding; drop oversize
            # data to the frame size instead of crashing the loop.
            frame = (frame + b"\x00" * FRAME_BYTES)[:FRAME_BYTES]
        events: list[VadEvent] = []
        speech = self._is_speech(frame)

        if not self._speaking:
            # Idle: adapt the noise floor on quiet frames only.
            if not speech:
                rms = frame_rms(frame)
                self._noise_floor = (
                    (1 - self._cfg.noise_adapt) * self._noise_floor
                    + self._cfg.noise_adapt * max(rms, 1.0)
                )
                self._speech_frames = 0
            else:
                # Possible speech onset.
                self._speech_frames += 1
            self._pending.append(frame)
            if len(self._pending) > self._pending_max:
                self._pending.pop(0)
            if speech and self._speech_frames * FRAME_MS >= self._cfg.min_speech_ms:
                self._speaking = True
                self._silence_frames = 0
                self._turn_frames = self._speech_frames
                self._buffer = bytearray(b"".join(self._pending))
                self._pending = []
                events.append(SpeechStarted())
            return events

        # Speaking: track the turn.
        self._turn_frames += 1
        self._buffer += frame
        if speech:
            self._silence_frames = 0
        else:
            self._silence_frames += 1

        silence_ms = self._silence_frames * FRAME_MS
        turn_ms = self._turn_frames * FRAME_MS
        if silence_ms >= self._cfg.silence_ms or turn_ms >= self._cfg.max_turn_ms:
            audio = bytes(self._buffer)
            self.reset()
            events.append(TurnEnded(audio=audio))
        return events

    def flush(self) -> list[VadEvent]:
        """End an in-progress turn immediately (session teardown)."""
        if not self._speaking:
            self.reset()
            return []
        audio = bytes(self._buffer)
        self.reset()
        return [TurnEnded(audio=audio)]


def pcm_to_wav(pcm: bytes, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Wrap raw 16 kHz mono PCM16 bytes in a WAV header (in-memory)."""
    import io
    import wave

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(pcm)
    return buf.getvalue()

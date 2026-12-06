"""Tests for live real-time voice conversation.

Everything here runs with fakes — no microphone, no Ollama, no real
Whisper/Piper models. The pipeline pieces (VAD turn detection, TTS
chunking, barge-in state machine, streaming handoff) are exercised
end to end through LiveSession, plus the two latent bugs the live
loop depends on (ElsyiaLoop.handle_voice's to_thread misuse and the
system_prompt kwarg no LLM provider accepts).
"""

from __future__ import annotations

import asyncio
import json
import math
import struct
from types import SimpleNamespace

import httpx
import pytest

from app.services.elsyia.loop import ElsyiaLoop
from app.services.llm.factory import get_llm_provider
from app.services.llm.nemotron import NemotronProvider
from app.services.voice.live_loop import LiveSession, LiveState, resolve_live_provider
from app.services.voice.piper_tts import (
    _extract_ready_chunks,
    split_speakable_chunks,
)
from app.services.voice.vad import (
    FRAME_BYTES,
    SpeechStarted,
    TurnEnded,
    VadConfig,
    VadTurnDetector,
    frame_rms,
    pcm_to_wav,
)

SAMPLE_RATE = 16000


@pytest.fixture(autouse=True)
def _no_proxy_env(monkeypatch):
    """httpx reads proxy env vars at client construction; this VM's
    NO_PROXY list (IPv6 bracket entries) breaks its URL parser."""
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                "http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        monkeypatch.delenv(var, raising=False)


# ----------------------------------------------------------------------
# Synthetic audio helpers
# ----------------------------------------------------------------------
def pcm_tone(seconds: float, freq: float = 440.0, amplitude: int = 4000) -> bytes:
    """PCM16 sine burst (sounds like speech to the energy VAD)."""
    count = int(seconds * SAMPLE_RATE)
    return struct.pack(
        f"<{count}h",
        *(
            int(amplitude * math.sin(2 * math.pi * freq * i / SAMPLE_RATE))
            for i in range(count)
        ),
    )


def pcm_silence(seconds: float) -> bytes:
    return b"\x00" * int(seconds * SAMPLE_RATE) * 2


def feed_all(detector: VadTurnDetector, pcm: bytes) -> list:
    """Feed PCM in 20 ms frames, collecting every event."""
    events: list = []
    for i in range(0, len(pcm), FRAME_BYTES):
        events.extend(detector.feed(pcm[i : i + FRAME_BYTES]))
    return events


# ----------------------------------------------------------------------
# VAD turn detection
# ----------------------------------------------------------------------
def test_frame_rms_silence_and_tone():
    assert frame_rms(pcm_silence(0.1)) == 0.0
    rms = frame_rms(pcm_tone(0.02, amplitude=4000))
    # Sine RMS is amplitude / sqrt(2).
    assert 2500 < rms < 3200


def test_vad_silence_only_produces_no_events():
    detector = VadTurnDetector()
    assert feed_all(detector, pcm_silence(2.0)) == []


def test_vad_speech_then_silence_ends_turn():
    detector = VadTurnDetector()
    events = feed_all(
        detector, pcm_silence(0.5) + pcm_tone(1.0) + pcm_silence(2.0)
    )
    kinds = [type(e).__name__ for e in events]
    assert kinds == ["SpeechStarted", "TurnEnded"]
    turn = events[1]
    assert isinstance(turn, TurnEnded)
    # 10 preroll frames + 50 speech frames + 45 silence frames (900 ms).
    assert len(turn.audio) == 105 * FRAME_BYTES
    assert not detector.speaking


def test_vad_short_burst_below_min_speech_is_ignored():
    detector = VadTurnDetector()
    # 100 ms of tone is shorter than min_speech_ms (250 ms).
    assert feed_all(detector, pcm_tone(0.1) + pcm_silence(1.0)) == []


def test_vad_max_turn_cap_forces_end():
    detector = VadTurnDetector(VadConfig(max_turn_ms=2000, silence_ms=5000))
    events = feed_all(detector, pcm_tone(5.0))
    assert any(isinstance(e, TurnEnded) for e in events)
    turn = next(e for e in events if isinstance(e, TurnEnded))
    # No silence before the burst, so the buffer holds exactly the
    # 2000 ms cap of speech (100 frames).
    assert len(turn.audio) == 100 * FRAME_BYTES


def test_vad_noise_floor_adapts_down_in_quiet_room():
    detector = VadTurnDetector()
    assert detector.noise_floor == 200.0
    feed_all(detector, pcm_silence(4.0))
    assert detector.noise_floor < 100.0


def test_vad_flush_ends_in_progress_turn():
    detector = VadTurnDetector()
    feed_all(detector, pcm_tone(1.0))
    assert detector.speaking
    events = detector.flush()
    assert len(events) == 1 and isinstance(events[0], TurnEnded)
    assert not detector.speaking
    assert detector.flush() == []


def test_pcm_to_wav_round_trips():
    import io
    import wave

    pcm = pcm_tone(0.1)
    wav_bytes = pcm_to_wav(pcm)
    assert wav_bytes[:4] == b"RIFF"
    with wave.open(io.BytesIO(wav_bytes), "rb") as wav_file:
        assert wav_file.getframerate() == 16000
        assert wav_file.getnchannels() == 1
        assert wav_file.getsampwidth() == 2
        assert wav_file.readframes(10000) == pcm


# ----------------------------------------------------------------------
# TTS chunking
# ----------------------------------------------------------------------
def test_split_speakable_chunks_sentences():
    assert split_speakable_chunks("Hello world. How are you?") == [
        "Hello world.",
        "How are you?",
    ]
    assert split_speakable_chunks("") == []
    assert split_speakable_chunks("One short line") == ["One short line"]


def test_split_speakable_chunks_long_sentence_splits_at_words():
    long_sentence = " ".join(["word"] * 60) + "."
    chunks = split_speakable_chunks(long_sentence, max_chars=50)
    assert len(chunks) > 1
    assert all(len(c) <= 50 for c in chunks)
    assert " ".join(chunks) == long_sentence


def test_extract_ready_chunks_keeps_partial_sentence_buffered():
    ready, rest = _extract_ready_chunks("Hello world. How are", 140)
    assert ready == ["Hello world."]
    assert rest == "How are"
    ready, rest = _extract_ready_chunks("How are you?", 140)
    assert ready == ["How are you?"]
    assert rest == ""


def test_extract_ready_chunks_force_splits_overlong_partial():
    ready, rest = _extract_ready_chunks(" ".join(["word"] * 40), 50)
    assert ready  # earlier words flushed so speech never stalls
    assert all(len(c) <= 50 for c in ready)
    assert rest  # the tail stays buffered


# ----------------------------------------------------------------------
# Fakes for the pipeline
# ----------------------------------------------------------------------
class FakeSTT:
    def __init__(self, text: str = "hello there"):
        self.text = text
        self.calls: list[dict] = []

    async def transcribe(self, audio_bytes, language=None, auto_detect=False):
        self.calls.append(
            {"bytes": len(audio_bytes), "auto_detect": auto_detect,
             "is_wav": audio_bytes[:4] == b"RIFF"}
        )
        return self.text


class FakeTTS:
    """Yields one fake WAV chunk per speakable chunk of the token flow."""

    def __init__(self, delay: float = 0.0):
        self.delay = delay
        self.synthesize_calls: list[str] = []

    async def synthesize_stream(self, text_stream, chunk_chars: int = 140):
        buffer = ""
        async for token in text_stream:
            buffer += token
            ready, buffer = _extract_ready_chunks(buffer, chunk_chars)
            for chunk in ready:
                if self.delay:
                    await asyncio.sleep(self.delay)
                yield b"WAV:" + chunk.encode()
        if buffer.strip():
            for chunk in split_speakable_chunks(buffer, chunk_chars):
                if self.delay:
                    await asyncio.sleep(self.delay)
                yield b"WAV:" + chunk.encode()

    async def synthesize(self, text: str):
        self.synthesize_calls.append(text)
        yield b"WAV:" + text.encode()


class FakeLoop:
    """Stand-in for ElsyiaLoop.handle_text_stream."""

    def __init__(self, tokens: list[str] | None = None, reply: str = "At your service."):
        self.tokens = tokens if tokens is not None else ["At ", "your ", "service."]
        self.reply = reply
        self.calls: list[dict] = []
        self.tool_only = False  # when True: no tokens, just a done event

    async def handle_text_stream(self, text, conversation_id=None, confirmed=None, provider=None):
        self.calls.append(
            {"text": text, "conversation_id": conversation_id,
             "confirmed": set(confirmed or ()), "provider": provider}
        )
        if not self.tool_only:
            for token in self.tokens:
                yield {"type": "token", "text": token}
        yield {
            "type": "done",
            "reply": self.reply,
            "intent": "none",
            "actions": [],
            "timings_ms": {},
            "conversation_id": "00000000-0000-0000-0000-000000000001",
        }


async def drain(session: LiveSession, timeout: float = 5.0) -> list:
    """Collect session events until reply_done/interrupted, or timeout."""
    events: list = []
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        try:
            event = await asyncio.wait_for(session.events.get(), timeout=0.2)
        except asyncio.TimeoutError:
            continue
        events.append(event)
        if isinstance(event, dict) and event.get("type") in ("reply_done", "interrupted"):
            break
    return events


def make_session(stt=None, tts=None, loop=None, **kwargs):
    settings = SimpleNamespace(
        LIVE_VAD_THRESHOLD_RMS=800.0,
        LIVE_VAD_NOISE_FACTOR=3.0,
        LIVE_VAD_MIN_SPEECH_MS=250,
        LIVE_VAD_SILENCE_MS=900,
        LIVE_VAD_MAX_TURN_MS=20000,
        LIVE_VAD_PREROLL_MS=200,
        LIVE_BARGE_IN_THRESHOLD_MULT=1.5,
        LIVE_BARGE_IN_MIN_SPEECH_MS=300,
        LIVE_TTS_CHUNK_CHARS=140,
        LIVE_STT_AUTO_DETECT=True,
        NVIDIA_API_KEY="",
        LIVE_PROVIDER="auto",
    )
    return LiveSession(
        stt=stt or FakeSTT(),
        tts=tts or FakeTTS(),
        loop=loop or FakeLoop(),
        settings=settings,
        **kwargs,
    )


# ----------------------------------------------------------------------
# Piper streaming TTS (real chunking logic, stubbed synthesis)
# ----------------------------------------------------------------------
async def test_piper_synthesize_stream_chunks_sentences(monkeypatch):
    from app.services.voice.piper_tts import PiperTTSProvider

    provider = PiperTTSProvider(voice="en_US-lessac-medium", models_dir="/tmp/nope")

    async def fake_load(self):
        return object()

    def fake_synth(self, voice, text):
        return b"WAV:" + text.encode()

    monkeypatch.setattr(PiperTTSProvider, "_load_voice", fake_load)
    monkeypatch.setattr(PiperTTSProvider, "_synthesize_sync", fake_synth)

    async def tokens():
        for token in ["Hello ", "world. ", "How are ", "you doing ", "today?"]:
            yield token

    chunks = [c async for c in provider.synthesize_stream(tokens())]
    assert chunks == [b"WAV:Hello world.", b"WAV:How are you doing today?"]


async def test_piper_synthesize_stream_first_chunk_before_stream_ends(monkeypatch):
    """The first sentence is speakable while the LLM is still going."""
    from app.services.voice.piper_tts import PiperTTSProvider

    provider = PiperTTSProvider(voice="en_US-lessac-medium", models_dir="/tmp/nope")

    async def fake_load(self):
        return object()

    def fake_synth(self, voice, text):
        return b"WAV:" + text.encode()

    monkeypatch.setattr(PiperTTSProvider, "_load_voice", fake_load)
    monkeypatch.setattr(PiperTTSProvider, "_synthesize_sync", fake_synth)

    received: list[bytes] = []
    started = asyncio.Event()

    async def slow_tokens():
        yield "First sentence here. "
        started.set()
        await asyncio.sleep(0.5)  # LLM still "thinking" of the rest
        yield "Second sentence here."

    async def consume():
        async for chunk in provider.synthesize_stream(slow_tokens()):
            received.append(chunk)

    task = asyncio.create_task(consume())
    await asyncio.wait_for(started.wait(), timeout=2)
    # The first chunk must arrive before the slow token stream finishes.
    for _ in range(50):
        if received:
            break
        await asyncio.sleep(0.01)
    assert received == [b"WAV:First sentence here."]
    await asyncio.wait_for(task, timeout=2)
    assert received == [b"WAV:First sentence here.", b"WAV:Second sentence here."]


# ----------------------------------------------------------------------
# Whisper auto-detect pass-through
# ----------------------------------------------------------------------
async def test_whisper_auto_detect_passes_language_none(monkeypatch):
    from app.services.voice.whisper_stt import WhisperSTTProvider

    seen: dict = {}

    class FakeModel:
        def transcribe(self, *args, **kwargs):
            seen.update(kwargs)

            class Seg:
                text = "namaste"

            class Info:
                duration = 1.0
                language = "hi"

            return [Seg()], Info()

    provider = WhisperSTTProvider()

    async def fake_load(self):
        return FakeModel()

    monkeypatch.setattr(WhisperSTTProvider, "_load_model", fake_load)

    assert await provider.transcribe(b"RIFFfake", auto_detect=True) == "namaste"
    assert seen["language"] is None  # auto-detect: no forced language

    assert await provider.transcribe(b"RIFFfake") == "namaste"
    assert seen["language"] == "en"  # default still forces English


# ----------------------------------------------------------------------
# Loop streaming + the two latent-bug fixes
# ----------------------------------------------------------------------
class StrictFakeLLM:
    """Mimics a real provider: NO system_prompt kwarg accepted."""

    def __init__(self, reply="At your service."):
        self.reply = reply
        self.seen_messages: list | None = None

    async def generate(self, messages, temperature=0.7, max_tokens=None):
        self.seen_messages = messages
        yield self.reply


@pytest.fixture
def strict_loop(monkeypatch):
    import app.services.elsyia.loop as loop_module

    fake = StrictFakeLLM()
    monkeypatch.setattr(loop_module.ElsyiaLoop, "_llm_provider", lambda self: fake)
    return ElsyiaLoop(), fake


async def test_loop_ask_llm_puts_system_prompt_in_messages(strict_loop):
    elsyia, fake = strict_loop
    reply = await elsyia._ask_llm("hello", elsyia._conversations.get_or_create().conversation_id)
    assert reply == "At your service."
    # System prompt is a message now — no system_prompt kwarg is passed.
    assert fake.seen_messages[0]["role"] == "system"
    assert fake.seen_messages[-1] == {"role": "user", "content": "hello"}


async def test_loop_handle_text_stream_yields_tokens_then_done(strict_loop):
    elsyia, _ = strict_loop
    events = [e async for e in elsyia.handle_text_stream("hello")]
    assert events[0] == {"type": "token", "text": "At your service."}
    done = events[-1]
    assert done["type"] == "done"
    assert done["reply"] == "At your service."
    assert done["conversation_id"]
    history = elsyia._conversations.get_history(
        __import__("uuid").UUID(done["conversation_id"])
    )
    roles = [m.role.value for m in history.messages]
    assert roles == ["user", "assistant"]


async def test_loop_handle_voice_awaits_transcribe(monkeypatch):
    """Regression test: handle_voice must await the async STT call
    (asyncio.to_thread on a coroutine returns the coroutine, un-awaited,
    and every voice turn failed)."""
    import app.services.elsyia.loop as loop_module

    class FakeSTT2:
        async def transcribe(self, audio):
            return "what time is it"

    monkeypatch.setattr(loop_module, "get_stt_provider", lambda *a, **k: FakeSTT2())
    monkeypatch.setattr(loop_module.ElsyiaLoop, "_llm_provider", lambda self: StrictFakeLLM())
    elsyia = ElsyiaLoop()
    result = await elsyia.handle_voice(b"fake-wav-bytes")
    assert result.transcript == "what time is it"
    assert result.reply  # time tool answered, no crash


async def test_loop_stream_falls_back_when_primary_brain_fails(monkeypatch):
    import app.services.elsyia.loop as loop_module

    from app.core import ConfigurationError

    class FailingLLM:
        async def generate(self, messages, temperature=0.7, max_tokens=None):
            raise RuntimeError("Nemotron down")
            yield  # pragma: no cover — makes this an async generator

    tried: list[str] = []

    def fake_get_provider(name):
        tried.append(name)
        if name == "nemotron":
            return FailingLLM()
        # Gemini has no key in tests: resolution fails, chain moves on.
        raise ConfigurationError(f"{name} not configured")

    monkeypatch.setattr(loop_module, "get_llm_provider", fake_get_provider)
    monkeypatch.setattr(
        loop_module.ElsyiaLoop, "_llm_provider", lambda self: StrictFakeLLM("fallback here")
    )
    elsyia = ElsyiaLoop()
    events = [e async for e in elsyia.handle_text_stream("hello", provider="nemotron")]
    tokens = [e["text"] for e in events if e["type"] == "token"]
    assert tokens == ["fallback here"]
    assert events[-1]["type"] == "done"
    # The chain tried Gemini (free tier) before the local brain.
    assert tried == ["nemotron", "gemini"]


# ----------------------------------------------------------------------
# Nemotron provider + live provider resolution
# ----------------------------------------------------------------------
def test_nemotron_provider_requires_key():
    from app.core import LLMError

    with pytest.raises(LLMError):
        NemotronProvider(api_key="")


def test_nemotron_provider_defaults(monkeypatch):
    # httpx reads proxy env vars at client construction; this VM's
    # NO_PROXY list (IPv6 bracket entries) breaks its URL parser.
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                "http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        monkeypatch.delenv(var, raising=False)
    provider = NemotronProvider(api_key="nvapi-test")
    assert provider.model == "nvidia/nemotron-3.5-lightning-30b-a3b"
    assert provider.base_url == "https://integrate.api.nvidia.com/v1"


def test_get_llm_provider_nemotron_without_key_errors():
    from app.core import ConfigurationError

    with pytest.raises(ConfigurationError):
        get_llm_provider("nemotron")


def test_resolve_live_provider():
    auto_with_key = SimpleNamespace(LIVE_PROVIDER="auto", NVIDIA_API_KEY="nvapi-x")
    assert resolve_live_provider(auto_with_key) == "nemotron"
    auto_no_key = SimpleNamespace(LIVE_PROVIDER="auto", NVIDIA_API_KEY="")
    assert resolve_live_provider(auto_no_key) is None
    assert resolve_live_provider(SimpleNamespace(LIVE_PROVIDER="ollama", NVIDIA_API_KEY="nvapi-x")) == "ollama"
    assert resolve_live_provider(SimpleNamespace(LIVE_PROVIDER="bogus", NVIDIA_API_KEY="")) is None


# ----------------------------------------------------------------------
# LiveSession: full turn, barge-in, no-speech, tool turn
# ----------------------------------------------------------------------
async def test_live_session_full_turn():
    stt = FakeSTT("hello there")
    loop = FakeLoop()
    session = make_session(stt=stt, loop=loop)
    # 0.3 s silence, 0.8 s speech, 1.5 s silence -> one turn.
    pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
    for i in range(0, len(pcm), FRAME_BYTES):
        await session.feed_audio(pcm[i : i + FRAME_BYTES])
    events = await drain(session)
    types = [e.get("type") if isinstance(e, dict) else "audio" for e in events]
    assert "speech_started" in types
    assert {"type": "transcript", "text": "hello there"} in events
    assert any(e.get("type") == "token" for e in events if isinstance(e, dict))
    assert "audio" in types
    assert events[-1]["type"] == "reply_done"
    assert session.state == LiveState.LISTENING
    # STT got a real WAV with auto-detection on.
    assert stt.calls and stt.calls[0]["auto_detect"] is True
    assert stt.calls[0]["is_wav"] is True
    # Session memory: the loop saw the transcript, and the session
    # adopted the conversation id from the loop's done event, so the
    # next turn continues the same conversation.
    assert loop.calls and loop.calls[0]["text"] == "hello there"
    assert session.conversation_id is not None
    await session.close()


async def test_live_session_no_speech_returns_to_listening():
    stt = FakeSTT("")
    session = make_session(stt=stt)
    pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
    for i in range(0, len(pcm), FRAME_BYTES):
        await session.feed_audio(pcm[i : i + FRAME_BYTES])
    events = await drain(session, timeout=3.0)
    assert any(isinstance(e, dict) and e.get("type") == "no_speech" for e in events)
    assert session.state == LiveState.LISTENING
    await session.close()


async def test_live_session_tool_turn_still_speaks():
    loop = FakeLoop(reply="It's 2:30 PM.")
    loop.tool_only = True  # no tokens: tool-routed turn
    tts = FakeTTS()
    session = make_session(tts=tts, loop=loop)
    pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
    for i in range(0, len(pcm), FRAME_BYTES):
        await session.feed_audio(pcm[i : i + FRAME_BYTES])
    events = await drain(session)
    assert any(isinstance(e, bytes) for e in events)  # reply spoken
    assert tts.synthesize_calls == ["It's 2:30 PM."]
    assert events[-1]["type"] == "reply_done"
    await session.close()


async def test_live_session_barge_in_cancels_reply():
    # Slow LLM + slow TTS so Elysia is mid-sentence when interrupted.
    # Tokens carry sentence punctuation: without it, no chunk is
    # speakable until the stream ends and there is nothing to interrupt.
    sentences = [f"Sentence number {i}. " for i in range(10)]
    loop = FakeLoop(tokens=sentences, reply="".join(sentences))
    tts = FakeTTS(delay=0.05)
    session = make_session(tts=tts, loop=loop)
    pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
    for i in range(0, len(pcm), FRAME_BYTES):
        await session.feed_audio(pcm[i : i + FRAME_BYTES])

    # Wait until Elysia is speaking.
    deadline = asyncio.get_running_loop().time() + 5.0
    while session.state != LiveState.SPEAKING:
        assert asyncio.get_running_loop().time() < deadline, "never started speaking"
        await asyncio.sleep(0.02)

    await session.barge_in()
    assert session.state == LiveState.LISTENING

    # Nothing may be spoken after the interruption marker.
    post: list = []
    try:
        while True:
            event = await asyncio.wait_for(session.events.get(), timeout=0.5)
            post.append(event)
            if isinstance(event, dict) and event.get("type") == "interrupted":
                break
    except asyncio.TimeoutError:
        pytest.fail("no interrupted event after barge-in")
    await asyncio.sleep(0.3)
    while not session.events.empty():
        post.append(session.events.get_nowait())
    after_interrupt = post[post.index(next(e for e in post if isinstance(e, dict) and e.get("type") == "interrupted")) + 1 :]
    assert not any(isinstance(e, bytes) for e in after_interrupt)
    await session.close()


async def test_live_session_server_vad_barge_in():
    """Speech arriving while Elysia speaks also interrupts (no client event)."""
    loop = FakeLoop(tokens=[f"Sentence number {i}. " for i in range(10)], reply="x")
    # Slow TTS keeps Elysia speaking long enough to interrupt her.
    session = make_session(tts=FakeTTS(delay=0.05), loop=loop)
    pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
    for i in range(0, len(pcm), FRAME_BYTES):
        await session.feed_audio(pcm[i : i + FRAME_BYTES])
    deadline = asyncio.get_running_loop().time() + 5.0
    while session.state != LiveState.SPEAKING:
        assert asyncio.get_running_loop().time() < deadline, "never started speaking"
        await asyncio.sleep(0.02)
    # User talks over Elysia: 0.6 s of speech while she speaks.
    for i in range(0, len(pcm_tone(0.6)), FRAME_BYTES):
        await session.feed_audio(pcm_tone(0.6)[i : i + FRAME_BYTES])
    deadline = asyncio.get_running_loop().time() + 3.0
    while session.state != LiveState.LISTENING:
        assert asyncio.get_running_loop().time() < deadline, "barge-in did not fire"
        await asyncio.sleep(0.02)
    await session.close()


# ----------------------------------------------------------------------
# WebSocket endpoint (minimal app, faked providers)
# ----------------------------------------------------------------------
def test_websocket_live_end_to_end(monkeypatch):
    import json

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import app.api.v1.voice as voice_module
    from app.api.v1.voice import router as voice_router

    app = FastAPI()
    app.include_router(voice_router, prefix="/voice")

    monkeypatch.setattr(
        voice_module, "get_stt_provider", lambda *a, **k: FakeSTT("hello there")
    )
    monkeypatch.setattr(voice_module, "get_tts_provider", lambda *a, **k: FakeTTS())
    monkeypatch.setattr(voice_module, "get_elsyia_loop", lambda: FakeLoop())

    client = TestClient(app)
    with client.websocket_connect("/voice/live") as ws:
        first = ws.receive_json()
        assert first == {"type": "state", "state": "listening"}

        pcm = pcm_silence(0.3) + pcm_tone(0.8) + pcm_silence(1.5)
        ws.send_bytes(pcm)  # one binary message; the session splits frames

        saw_transcript = False
        saw_audio = False
        got_reply_done = False
        for _ in range(200):
            msg = ws.receive()
            if "text" in msg:
                data = json.loads(msg["text"])
                if data.get("type") == "transcript":
                    saw_transcript = True
                    assert data["text"] == "hello there"
                elif data.get("type") == "reply_done":
                    got_reply_done = True
                    break
            elif "bytes" in msg:
                saw_audio = True
                assert msg["bytes"].startswith(b"WAV:")
        assert saw_transcript, "no transcript event arrived"
        assert saw_audio, "no audio chunk arrived"
        assert got_reply_done, "no reply_done event arrived"

        ws.send_json({"type": "end"})


# ----------------------------------------------------------------------
# Nemotron: Nano fallback, 429, auth errors
# ----------------------------------------------------------------------
def _sse_body(*texts: str) -> bytes:
    lines = "".join(
        f'data: {json.dumps({"choices": [{"delta": {"content": t}}]})}\n\n'
        for t in texts
    )
    return (lines + "data: [DONE]\n\n").encode()


def _mock_nemotron_client(handler) -> NemotronProvider:
    provider = NemotronProvider(api_key="nvapi-test")
    provider.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return provider


async def test_nemotron_unavailable_model_falls_back_to_nano():
    seen_models: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        seen_models.append(model)
        if model == "nvidia/nemotron-3.5-lightning-30b-a3b":
            return httpx.Response(404, json={"detail": "Model not found"})
        return httpx.Response(200, content=_sse_body("Nano ", "here."))

    provider = _mock_nemotron_client(handler)
    tokens = [
        t
        async for t in provider.generate(
            messages=[{"role": "user", "content": "hi"}]
        )
    ]
    assert tokens == ["Nano ", "here."]
    assert seen_models == [
        "nvidia/nemotron-3.5-lightning-30b-a3b",
        "nvidia/nemotron-nano-9b-v2",
    ]
    # The switch sticks for the rest of the session — no wasted 404s.
    assert provider.model == "nvidia/nemotron-nano-9b-v2"
    tokens = [
        t
        async for t in provider.generate(
            messages=[{"role": "user", "content": "hi again"}]
        )
    ]
    assert tokens == ["Nano ", "here."]
    assert seen_models == [
        "nvidia/nemotron-3.5-lightning-30b-a3b",
        "nvidia/nemotron-nano-9b-v2",
        "nvidia/nemotron-nano-9b-v2",
    ]


async def test_nemotron_rate_limit_raises_rate_limit_error():
    from app.core import RateLimitError

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429, headers={"retry-after": "5"}, content=b"slow down"
        )

    provider = _mock_nemotron_client(handler)
    with pytest.raises(RateLimitError) as excinfo:
        [
            t
            async for t in provider.generate(
                messages=[{"role": "user", "content": "hi"}]
            )
        ]
    assert excinfo.value.details["retry_after"] == "5"
    assert excinfo.value.details["provider"] == "nemotron"


async def test_nemotron_auth_error_does_not_retry_nano():
    from app.core import LLMError

    seen_models: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_models.append(json.loads(request.content)["model"])
        return httpx.Response(401, json={"detail": "invalid key"})

    provider = _mock_nemotron_client(handler)
    with pytest.raises(LLMError):
        [
            t
            async for t in provider.generate(
                messages=[{"role": "user", "content": "hi"}]
            )
        ]
    # A 401 is not a missing model: no Nano retry, the loop falls back.
    assert seen_models == ["nvidia/nemotron-3.5-lightning-30b-a3b"]


# ----------------------------------------------------------------------
# Loop fallback chain: Nemotron -> Gemini -> local Ollama
# ----------------------------------------------------------------------
async def test_loop_stream_chain_rate_limit_steps_down_to_local(monkeypatch):
    import app.services.elsyia.loop as loop_module

    from app.core import LLMError, RateLimitError, get_settings

    class FailingLLM:
        def __init__(self, exc: Exception):
            self.exc = exc

        async def generate(self, messages, temperature=0.7, max_tokens=None):
            raise self.exc
            yield  # pragma: no cover — makes this an async generator

    tried: list[str] = []

    def fake_get_provider(name):
        tried.append(name)
        if name == "nemotron":
            return FailingLLM(RateLimitError("Nemotron 429"))
        if name == "gemini":
            return FailingLLM(LLMError("Gemini down", provider="gemini"))
        raise AssertionError(f"unexpected provider {name}")

    monkeypatch.setattr(loop_module, "get_llm_provider", fake_get_provider)
    monkeypatch.setattr(
        loop_module.ElsyiaLoop,
        "_llm_provider",
        lambda self: StrictFakeLLM("local answer"),
    )
    monkeypatch.setattr(get_settings(), "LIVE_FALLBACK_BACKOFF_S", 0)
    elsyia = ElsyiaLoop()
    events = [e async for e in elsyia.handle_text_stream("hello", provider="nemotron")]
    tokens = [e["text"] for e in events if e["type"] == "token"]
    assert tokens == ["local answer"]
    assert events[-1]["type"] == "done"
    assert tried == ["nemotron", "gemini"]


async def test_loop_stream_no_override_uses_default_only(monkeypatch):
    import app.services.elsyia.loop as loop_module

    calls: list[str] = []

    def fake_get_provider(name):
        calls.append(name)
        raise AssertionError("no override means no factory lookup")

    monkeypatch.setattr(loop_module, "get_llm_provider", fake_get_provider)
    monkeypatch.setattr(
        loop_module.ElsyiaLoop,
        "_llm_provider",
        lambda self: StrictFakeLLM("local answer"),
    )
    elsyia = ElsyiaLoop()
    events = [e async for e in elsyia.handle_text_stream("hello")]
    assert [e["text"] for e in events if e["type"] == "token"] == ["local answer"]
    assert calls == []


# ----------------------------------------------------------------------
# /voice/live/config reports the brain chain
# ----------------------------------------------------------------------
def test_live_config_reports_brain_chain(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.core import get_settings
    from app.api.v1.voice import router as voice_router

    app = FastAPI()
    app.include_router(voice_router, prefix="/voice")
    client = TestClient(app)
    settings = get_settings()

    monkeypatch.setattr(settings, "NVIDIA_API_KEY", "")
    monkeypatch.setattr(settings, "LIVE_PROVIDER", "auto")
    data = client.get("/voice/live/config").json()
    assert data["nemotron_configured"] is False
    assert data["brain_chain"] == [data["provider"]]

    monkeypatch.setattr(settings, "NVIDIA_API_KEY", "nvapi-test")
    data = client.get("/voice/live/config").json()
    assert data["provider"] == "nemotron"
    assert data["nemotron_configured"] is True
    assert data["brain_chain"] == ["nemotron", "gemini", "ollama"]

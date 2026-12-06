"""
Voice API Endpoints

Handles speech-to-text (transcription) and text-to-speech (synthesis)
for the push-to-talk voice pipeline, plus the live conversation
WebSocket (continuous back-and-forth voice call).
"""

import asyncio
import json
from time import perf_counter
from uuid import UUID

from fastapi import APIRouter, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse

from app.core import STTError, TTSError, get_logger, get_settings
from app.models import SpeakRequest, TranscribeResponse
from app.services.elsyia.loop import get_elsyia_loop
from app.services.voice.factory import get_stt_provider, get_tts_provider
from app.services.voice.live_loop import LiveSession, resolve_live_provider

logger = get_logger("api.voice")
router = APIRouter()


@router.post("/transcribe", response_model=TranscribeResponse)
async def transcribe(audio: UploadFile) -> TranscribeResponse:
    """
    Transcribe an uploaded audio clip (push-to-talk recording) to text.

    Args:
        audio: Audio file upload. faster-whisper decodes via PyAV, so
            common browser recording formats (webm/opus, ogg, wav) all
            work without client-side conversion — see
            frontend/src/lib/voice.ts for what the Electron app sends.

    Returns:
        Transcribed text.
    """
    settings = get_settings()
    audio_bytes = await audio.read()

    logger.info(f"Voice API received: {len(audio_bytes)} bytes, content-type={audio.content_type}")

    try:
        started = perf_counter()
        stt = get_stt_provider(settings.DEFAULT_STT_PROVIDER)
        text = await stt.transcribe(audio_bytes)
        logger.info("STT completed in %.1f ms", (perf_counter() - started) * 1000)
    except STTError as e:
        logger.error(f"Transcription failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))
    except Exception as e:
        logger.error(f"Unexpected error during transcription: {e}")
        raise HTTPException(status_code=500, detail="An unexpected error occurred")

    return TranscribeResponse(text=text)


@router.post("/speak")
async def speak(request: SpeakRequest) -> StreamingResponse:
    """
    Synthesize speech audio from text.

    Args:
        request: Text to speak.

    Returns:
        WAV audio stream.
    """
    settings = get_settings()

    try:
        text = request.text.strip()
        if len(text) > settings.PIPER_MAX_CHARS:
            text = text[: settings.PIPER_MAX_CHARS].rsplit(" ", 1)[0] + "..."
        started = perf_counter()
        tts = get_tts_provider(settings.DEFAULT_TTS_PROVIDER)

        async def generate():
            async for chunk in tts.synthesize(text):
                yield chunk
            logger.info("TTS completed in %.1f ms for %s characters", (perf_counter() - started) * 1000, len(text))

        return StreamingResponse(generate(), media_type="audio/wav")
    except TTSError as e:
        logger.error(f"Synthesis failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))
    except Exception as e:
        logger.error(f"Unexpected error during synthesis: {e}")
        raise HTTPException(status_code=500, detail="An unexpected error occurred")


@router.get("/live/config")
async def live_config() -> dict:
    """
    Live-conversation settings for the frontend: sample rate, VAD
    tuning, and which brain will answer (Nemotron cloud when a key is
    configured, otherwise the local Ollama model). ``brain_chain`` is
    the fallback order the loop steps down if a brain fails before
    replying: Nemotron -> Gemini free tier -> local Ollama.
    """
    settings = get_settings()
    provider = resolve_live_provider(settings) or settings.DEFAULT_LLM_PROVIDER
    if provider == "nemotron":
        brain_chain = ["nemotron", "gemini", "ollama"]
    elif provider == "gemini":
        brain_chain = ["gemini", "ollama"]
    else:
        brain_chain = [provider]
    return {
        "sample_rate": 16000,
        "frame_ms": 20,
        "vad": {
            "threshold_rms": settings.LIVE_VAD_THRESHOLD_RMS,
            "noise_factor": settings.LIVE_VAD_NOISE_FACTOR,
            "min_speech_ms": settings.LIVE_VAD_MIN_SPEECH_MS,
            "silence_ms": settings.LIVE_VAD_SILENCE_MS,
            "max_turn_ms": settings.LIVE_VAD_MAX_TURN_MS,
            "preroll_ms": settings.LIVE_VAD_PREROLL_MS,
        },
        "barge_in_min_speech_ms": settings.LIVE_BARGE_IN_MIN_SPEECH_MS,
        "tts_chunk_chars": settings.LIVE_TTS_CHUNK_CHARS,
        "provider": provider,
        "brain_chain": brain_chain,
        "nemotron_configured": bool((settings.NVIDIA_API_KEY or "").strip()),
        "stt_auto_detect": settings.LIVE_STT_AUTO_DETECT,
    }


@router.websocket("/live")
async def live_conversation(websocket: WebSocket) -> None:
    """
    Live voice conversation over one WebSocket.

    Client -> server:
    - binary frames: 16 kHz mono PCM16 mic audio (any chunk size).
    - ``{"type": "start", "conversation_id": "<uuid>", "provider": "<name>"}``
      (optional — resume a conversation / force a brain).
    - ``{"type": "barge_in"}`` — user is talking over Elysia.
    - ``{"type": "end"}`` — hang up.

    Server -> client:
    - JSON events: ``state`` / ``speech_started`` / ``transcript`` /
      ``token`` / ``reply_done`` / ``no_speech`` / ``interrupted`` /
      ``error``.
    - binary frames: one WAV chunk per spoken sentence.
    """
    await websocket.accept()
    settings = get_settings()
    try:
        stt = get_stt_provider(settings.DEFAULT_STT_PROVIDER)
        tts = get_tts_provider(settings.DEFAULT_TTS_PROVIDER)
        loop = get_elsyia_loop()
    except Exception as exc:
        logger.error(f"Live voice unavailable: {exc}")
        await websocket.send_json(
            {"type": "error", "error": f"Live voice unavailable: {exc}"}
        )
        await websocket.close()
        return

    session = LiveSession(stt=stt, tts=tts, loop=loop)
    stop = asyncio.Event()

    async def sender() -> None:
        while not stop.is_set():
            event = await session.events.get()
            if isinstance(event, bytes):
                await websocket.send_bytes(event)
            else:
                await websocket.send_json(event)

    sender_task = asyncio.create_task(sender())
    try:
        await websocket.send_json({"type": "state", "state": "listening"})
        while True:
            message = await websocket.receive()
            if message.get("bytes") is not None:
                await session.feed_audio(message["bytes"])
            elif message.get("text") is not None:
                try:
                    data = json.loads(message["text"])
                except json.JSONDecodeError:
                    continue
                msg_type = data.get("type")
                if msg_type == "barge_in":
                    await session.barge_in()
                elif msg_type == "end":
                    break
                elif msg_type == "start":
                    raw_conv = data.get("conversation_id")
                    if raw_conv:
                        try:
                            session.set_conversation_id(UUID(raw_conv))
                        except ValueError:
                            pass
                    provider = data.get("provider")
                    if isinstance(provider, str):
                        session.set_provider(provider)
    except WebSocketDisconnect:
        logger.info("Live conversation disconnected")
    finally:
        stop.set()
        sender_task.cancel()
        await session.close()

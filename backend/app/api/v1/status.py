"""
Status API Endpoints

Health checks and system status.
"""

import time

from fastapi import APIRouter

from app.core import get_settings

router = APIRouter()


@router.get("/")
async def get_status():
    """
    Get API status.

    Returns:
        Status information including version and phase
    """
    return {
        "status": "ok",
        "version": "0.1.0",
        "phase": 1,
        "name": "Elysia"
    }


@router.get("/providers")
async def get_providers():
    """
    Get available providers and their configuration.

    Availability reflects configuration only (a key present in settings);
    it never exposes key values. Ollama is local and always listed.
    """
    settings = get_settings()

    llm_available = ["ollama"]
    if getattr(settings, "NVIDIA_API_KEY", ""):
        llm_available.insert(0, "nemotron")
    if getattr(settings, "GOOGLE_API_KEY", ""):
        llm_available.append("gemini")
    if getattr(settings, "OPENROUTER_API_KEY", ""):
        llm_available.append("openrouter")

    return {
        "llm": {
            "default": settings.DEFAULT_LLM_PROVIDER,
            "default_model": settings.DEFAULT_LLM_MODEL,
            "available": llm_available,
            "models": {
                "nemotron": getattr(settings, "NEMOTRON_MODEL", ""),
                "gemini": getattr(settings, "GEMINI_MODEL", ""),
                "ollama": settings.DEFAULT_LLM_MODEL,
                "openrouter": getattr(settings, "OPENROUTER_MODEL", ""),
            },
        },
        "stt": {
            "default": settings.DEFAULT_STT_PROVIDER,
            "available": ["whisper"],
        },
        "tts": {
            "default": settings.DEFAULT_TTS_PROVIDER,
            "available": ["piper"],
        },
    }


@router.get("/system")
async def get_system():
    """
    Live host metrics for the Command Center System Overview panel.

    Read-only psutil snapshot: CPU, memory, disk, network counters
    (the frontend derives a rate from successive polls), battery and
    uptime. Every field degrades to None instead of failing the call.
    """
    try:
        import psutil
    except Exception:  # noqa: BLE001 - panel must degrade, not crash
        return {"available": False}

    def safe(fn):
        try:
            return fn()
        except Exception:  # noqa: BLE001
            return None

    memory = safe(lambda: psutil.virtual_memory())
    disk = safe(lambda: psutil.disk_usage("/"))
    net = safe(lambda: psutil.net_io_counters())
    battery = safe(lambda: psutil.sensors_battery())
    boot_time = safe(lambda: psutil.boot_time())

    return {
        "available": True,
        "cpu_percent": safe(lambda: psutil.cpu_percent(interval=0.1)),
        "memory_percent": memory.percent if memory else None,
        "memory_used_gb": round(memory.used / 1e9, 1) if memory else None,
        "memory_total_gb": round(memory.total / 1e9, 1) if memory else None,
        "disk_percent": disk.percent if disk else None,
        "disk_free_gb": round(disk.free / 1e9, 1) if disk else None,
        "net_bytes_sent": net.bytes_sent if net else None,
        "net_bytes_recv": net.bytes_recv if net else None,
        "battery_percent": round(battery.percent) if battery else None,
        "battery_plugged": battery.power_plugged if battery else None,
        "uptime_seconds": int(time.time() - boot_time) if boot_time else None,
    }

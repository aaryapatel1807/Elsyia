"""
Elsyia Hands — the screen-acting engine.

Elsyia's brain decides; Hands clicks. The executor is Freefall
(https://github.com/walidboulanouar/freefall, MIT — see
backend/vendor/freefall/NOTICE-ELSYIA.md), vendored under
backend/vendor/freefall and driven as a subprocess:

    python -m freefall run --text "<task>" --provider <vendor:model>
        --dry-run          (default: plans and prints, clicks nothing)
        --live --yes-live  (only on explicit per-task opt-in)

Safety posture:
- Dry-run is the default for every task. Live mode must be requested
  explicitly per task by the user in the Command Center; there is no
  setting that makes live the default.
- One task at a time. Starting a second task while one runs is refused.
- Stop terminates the subprocess (the Command Center Emergency Stop and
  Freefall's own Esc-twice both work on the user's machine).
- The planner is a vision model: Gemini if a Google key is configured,
  else OpenRouter, else the local Ollama model. Nemotron is Elsyia's
  conversation brain, not the screen planner (it cannot see the screen).
- API keys reach the subprocess through its environment only, never
  through argv, logs, or API responses.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional

BACKEND_DIR = Path(__file__).resolve().parents[2]
VENDOR_DIR = BACKEND_DIR / "vendor" / "freefall"
PACKAGE_DIR = VENDOR_DIR / "freefall"

MAX_LOG_LINES = 200


def vendored_version() -> Optional[str]:
    init = PACKAGE_DIR / "__init__.py"
    try:
        match = re.search(r'__version__\s*=\s*"([^"]+)"', init.read_text(encoding="utf-8"))
        return match.group(1) if match else None
    except OSError:
        return None


def is_vendored() -> bool:
    return (PACKAGE_DIR / "cli.py").exists() and (VENDOR_DIR / "LICENSE").exists()


def provider_spec(settings: Any) -> tuple[str, dict[str, str]]:
    """Pick the Freefall planner spec + key env from Elsyia settings."""
    google_key = getattr(settings, "GOOGLE_API_KEY", "") or ""
    if google_key:
        model = getattr(settings, "GEMINI_MODEL", "") or "gemini-2.0-flash"
        return f"gemini:{model}", {"GEMINI_API_KEY": google_key, "GOOGLE_API_KEY": google_key}
    openrouter_key = getattr(settings, "OPENROUTER_API_KEY", "") or ""
    if openrouter_key:
        model = getattr(settings, "OPENROUTER_MODEL", "") or "anthropic/claude-haiku-4.5"
        return f"openrouter:{model}", {"OPENROUTER_API_KEY": openrouter_key}
    model = getattr(settings, "DEFAULT_LLM_MODEL", "") or "llama3.2"
    return f"ollama:{model}", {}


def build_command(text: str, live: bool, spec: str) -> list[str]:
    cmd = [sys.executable, "-m", "freefall", "run", "--text", text, "--provider", spec]
    if live:
        cmd += ["--live", "--yes-live"]
    else:
        cmd += ["--dry-run"]
    return cmd


class HandsTask:
    def __init__(self, text: str, live: bool, spec: str) -> None:
        self.id = uuid.uuid4().hex[:12]
        self.text = text
        self.live = live
        self.provider = spec
        self.status = "running"  # running | done | failed | stopped
        self.exit_code: Optional[int] = None
        self.started_at = time.time()
        self.finished_at: Optional[float] = None
        self.log: list[str] = []
        self.process: Optional[subprocess.Popen] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "text": self.text,
            "mode": "live" if self.live else "dry-run",
            "provider": self.provider,
            "status": self.status,
            "exit_code": self.exit_code,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "log": self.log[-MAX_LOG_LINES:],
        }


class HandsEngine:
    """Owns the (single) running Hands task subprocess."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._current: Optional[HandsTask] = None
        self._history: list[HandsTask] = []

    def status(self, settings: Any) -> dict[str, Any]:
        spec, _ = provider_spec(settings)
        with self._lock:
            current = self._current.to_dict() if self._current else None
        return {
            "engine": "Elsyia Hands",
            "powered_by": "Freefall (MIT)",
            "vendored": is_vendored(),
            "version": vendored_version(),
            "planner": spec,
            "default_mode": "dry-run",
            "current_task": current,
        }

    def start(self, text: str, live: bool, settings: Any) -> HandsTask:
        text = (text or "").strip()
        if not text:
            raise ValueError("Task text is empty")
        if not is_vendored():
            raise RuntimeError("Freefall engine is not vendored (backend/vendor/freefall missing)")
        with self._lock:
            if self._current and self._current.status == "running":
                raise RuntimeError("A Hands task is already running; stop it first")
            spec, key_env = provider_spec(settings)
            task = HandsTask(text, live, spec)
            env = dict(os.environ)
            env.update(key_env)
            env["PYTHONPATH"] = str(VENDOR_DIR) + os.pathsep + env.get("PYTHONPATH", "")
            env["PYTHONUNBUFFERED"] = "1"
            task.process = subprocess.Popen(
                build_command(text, live, spec),
                cwd=str(BACKEND_DIR),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            self._current = task
            self._history.append(task)
            threading.Thread(target=self._pump, args=(task,), daemon=True).start()
            return task

    def _pump(self, task: HandsTask) -> None:
        proc = task.process
        assert proc is not None and proc.stdout is not None
        for line in proc.stdout:
            task.log.append(line.rstrip())
            if len(task.log) > MAX_LOG_LINES * 2:
                task.log = task.log[-MAX_LOG_LINES:]
        task.exit_code = proc.wait()
        task.finished_at = time.time()
        if task.status == "running":
            task.status = "done" if task.exit_code == 0 else "failed"

    def stop(self) -> Optional[HandsTask]:
        with self._lock:
            task = self._current
            if not task or task.status != "running" or not task.process:
                return task
            task.status = "stopped"
            task.process.terminate()
            return task

    def get(self, task_id: str) -> Optional[HandsTask]:
        with self._lock:
            for task in reversed(self._history):
                if task.id == task_id:
                    return task
        return None


_engine = HandsEngine()


def get_hands_engine() -> HandsEngine:
    return _engine

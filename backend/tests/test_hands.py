"""Elsyia Hands (vendored Freefall) wiring tests.

These never start a real task: they pin the safety defaults
(dry-run unless explicitly live), provider selection, and that the
MIT licence notice travels with the vendored engine.
"""
from types import SimpleNamespace

from app.services.hands import (
    build_command,
    get_hands_engine,
    is_vendored,
    provider_spec,
    vendored_version,
)


def test_freefall_vendored_with_licence():
    assert is_vendored()
    assert vendored_version() == "0.3.0"


def test_dry_run_is_the_default():
    cmd = build_command("open the Downloads folder", live=False, spec="gemini:x")
    assert "--dry-run" in cmd
    assert "--live" not in cmd


def test_live_requires_explicit_opt_in():
    cmd = build_command("open the Downloads folder", live=True, spec="gemini:x")
    assert "--live" in cmd and "--yes-live" in cmd
    assert "--dry-run" not in cmd


def test_gemini_is_the_screen_planner_when_keyed():
    spec, env = provider_spec(SimpleNamespace(GOOGLE_API_KEY="k", GEMINI_MODEL="gemini-x"))
    assert spec == "gemini:gemini-x"
    assert env["GEMINI_API_KEY"] == "k"


def test_openrouter_then_ollama_fallbacks():
    spec, _ = provider_spec(
        SimpleNamespace(GOOGLE_API_KEY="", OPENROUTER_API_KEY="k", OPENROUTER_MODEL="m"))
    assert spec == "openrouter:m"
    spec, env = provider_spec(
        SimpleNamespace(GOOGLE_API_KEY="", OPENROUTER_API_KEY="", DEFAULT_LLM_MODEL="llama3.2"))
    assert spec == "ollama:llama3.2"
    assert env == {}


def test_status_reports_engine_and_default_mode():
    status = get_hands_engine().status(
        SimpleNamespace(GOOGLE_API_KEY="k", GEMINI_MODEL="gemini-x"))
    assert status["engine"] == "Elsyia Hands"
    assert status["powered_by"] == "Freefall (MIT)"
    assert status["default_mode"] == "dry-run"
    assert status["vendored"] is True

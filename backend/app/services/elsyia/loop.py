"""Elsyia's real-time loop: the product's core.

One turn: optional STT -> intent routing -> tool execution -> Ollama
reasoning -> spoken reply. Every stage is timed so latency can be
measured and engineered down.

Design notes:
- Deterministic intents run first (fast path, no LLM needed) for
  commands like "play X on YouTube" or "what time is it".
- Everything else goes to the local LLM with the Elsyia persona.
- Destructive tools keep their confirmation gate: the turn returns
  `confirmation_required` and the caller re-sends with the tool name in
  `confirmed` after Aarya approves. Elsyia has full permission to act —
  confirmation is a safety rail, not a capability limit.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from app.core import RateLimitError, get_logger, get_settings
from app.models import MessageRole
from app.services.chat.conversation import ConversationManager
from app.services.llm.factory import get_llm_provider
from app.services.memory.consolidate import maybe_consolidate
from app.services.memory.store import get_memory_store
from app.services.tools.intent import looks_like_command, route_intent, route_with_llm
from app.services.elsyia.persona import ELSYIA_NAME, build_system_prompt
from app.services.tools.registry import registry
from app.services.voice.factory import get_stt_provider

logger = get_logger("elsyia.loop")


@dataclass
class ElsyiaTurnResult:
    transcript: str = ""
    reply: str = ""
    conversation_id: str = ""
    intent: str = "none"
    actions: list[dict[str, Any]] = field(default_factory=list)
    timings_ms: dict[str, float] = field(default_factory=dict)


def _format_time(result: Any) -> str:
    """Format a time tool result (ISO string or dict) for speech."""
    from datetime import datetime

    raw = result.get("time") if isinstance(result, dict) else result
    try:
        parsed = datetime.fromisoformat(str(raw))
        return parsed.strftime("%I:%M %p").lstrip("0")
    except (ValueError, TypeError):
        return str(raw)


def _format_date(result: Any) -> str:
    from datetime import datetime

    raw = result.get("date") if isinstance(result, dict) else result
    try:
        parsed = datetime.fromisoformat(str(raw))
        return parsed.strftime("%A, %d %B %Y")
    except (ValueError, TypeError):
        return str(raw)


def _describe_tool_result(tool_name: str, result: Any) -> str:
    """Turn a tool result into one or two short spoken sentences."""
    if tool_name == "get_current_time":
        return f"It's {_format_time(result)}."
    if tool_name == "get_current_date":
        return f"Today is {_format_date(result)}."
    if tool_name == "get_weather":
        desc = result.get("description", "")
        temp = result.get("temp_c", "?")
        high = result.get("day_high_c") or result.get("high_c", "?")
        low = result.get("low_c", "?")
        loc = result.get("location", "")
        return f"{loc}: {desc}, {temp}°C now, high {high}°C, low {low}°C."
    if tool_name == "get_system_stats":
        cpu = result.get("cpu_percent")
        mem = result.get("memory_percent")
        disk = result.get("disk_percent")
        parts = []
        parts.append(f"CPU {cpu}%" if cpu is not None else "CPU unknown")
        parts.append(f"memory {mem}%" if mem is not None else "memory unknown")
        parts.append(f"disk {disk}%")
        return "System: " + ", ".join(parts) + "."
    if tool_name == "morning_briefing":
        return result.get("summary", "Here's your briefing.")[:600]
    if not isinstance(result, dict):
        return str(result)[:300]
    if tool_name == "play_youtube":
        if result.get("mode") == "exact_video":
            return f"Playing {result.get('title', 'your video')} on YouTube."
        return "YouTube is open with your search results."
    if tool_name == "media_control":
        action = result.get("action", "")
        words = {"play_pause": "Done.", "next": "Skipped to the next one.",
                 "previous": "Back to the previous one."}
        return words.get(action, "Done.")
    if tool_name == "message_whatsapp":
        return f"WhatsApp is open with your message to {result.get('to', '')} — press send to deliver it."
    if tool_name == "open_linkedin":
        return "LinkedIn is open."
    if tool_name == "open_spotify":
        query = result.get("query", "")
        return f"Spotify is open{' with your search' if query else ''}."
    if tool_name == "set_timer":
        return result.get("message", "Timer set.")
    if tool_name == "take_note":
        return "Noted."
    if tool_name == "read_notes":
        notes = result.get("notes", "").strip()
        return notes[-600:] if notes else "You have no notes yet."
    if tool_name == "create_reminder":
        return result.get("message", "Reminder created.")
    if tool_name == "list_reminders":
        reminders = result.get("reminders", [])
        if not reminders:
            return "You have no pending reminders."
        items = [f"{r.get('title', '')} at {r.get('due_at', '')}" for r in reminders[:5]]
        return "Your reminders: " + "; ".join(items) + "."
    if tool_name == "check_gmail":
        messages = result.get("unread", [])
        if not messages:
            return "Your inbox is clear — no unread email."
        lines = [f"{m.get('from', '')}: {m.get('subject', '')}" for m in messages[:5]]
        return f"You have {len(messages)} unread. " + "; ".join(lines) + "."
    if tool_name == "search_gmail":
        messages = result.get("results", [])
        if not messages:
            return "No emails matched that search."
        lines = [f"{m.get('from', '')}: {m.get('subject', '')}" for m in messages[:5]]
        return f"Found {len(messages)}. " + "; ".join(lines) + "."
    if tool_name == "read_gmail":
        body = (result.get("body", "") or "").strip().replace("\n", " ")
        snippet = " ".join(body.split())[:400]
        return f"From {result.get('from', '')}, subject {result.get('subject', '')}. {snippet}"
    if tool_name == "send_gmail":
        return f"Email sent to {result.get('to', '')}."
    if tool_name in {"connect_gmail", "connect_calendar"}:
        status = result.get("status", "")
        return "Already connected." if status == "already_connected" else "Connected."
    if tool_name == "calendar_today":
        events = result.get("events", [])
        if not events:
            return "Nothing on your calendar today."
        items = [f"{e.get('title', '')} at {e.get('start', '')}" for e in events[:6]]
        return "Today: " + "; ".join(items) + "."
    if tool_name == "create_calendar_event":
        return f"Added {result.get('title', 'the event')} to your calendar."
    if tool_name == "search_web":
        results = result.get("results", [])
        if not results:
            return "I couldn't find anything on that."
        first = results[0]
        return f"{first.get('title', '')}: {(first.get('snippet', '') or '')[:300]}"
    if tool_name == "summarize_document":
        return (result.get("summary", "") or "")[:500]
    if tool_name == "launch_application":
        return f"{result.get('application', 'The app')} is launching."
    if tool_name == "show_instagram_reels":
        reels = result.get("reels", [])
        if not reels:
            return result.get("note", "Opened your Instagram reels.")
        first = reels[0]
        cap = (first.get("caption") or "").strip()
        who = first.get("username") or "someone"
        extra = f" — {cap[:120]}" if cap else ""
        more = f" Plus {len(reels) - 1} more." if len(reels) > 1 else ""
        return f"Opened the top reel from {who}{extra}.{more}"
    if tool_name == "describe_instagram_reel":
        summary = (result.get("summary") or "").strip()
        if summary:
            return summary[:500]
        return result.get("note", "Opened the reel.")
    # Generic fallback: brief key summary, never a raw dict dump.
    message = result.get("message")
    if isinstance(message, str) and message.strip():
        return message.strip()[:300]
    return "Done."


class ElsyiaLoop:
    """Runs Elsyia turns end to end with per-stage latency tracking."""

    def __init__(self) -> None:
        self._conversations = ConversationManager()
        self._llm = None

    def _llm_provider(self):
        if self._llm is None:
            settings = get_settings()
            self._llm = get_llm_provider(settings.DEFAULT_LLM_PROVIDER)
        return self._llm

    async def _run_tool(
        self, tool_name: str, arguments: dict[str, Any], confirmed: set[str]
    ) -> tuple[dict[str, Any], str]:
        """Execute one tool. Returns (action_record, spoken_reply)."""
        # ask_user in a single turn: just speak the question back.
        if tool_name == "ask_user":
            question = str(
                (arguments or {}).get("question") or "What did you have in mind?"
            ).strip()
            record = {
                "tool": tool_name,
                "status": "ok",
                "result": {"question": question},
                "confirmation_required": False,
            }
            return record, question
        executed = await registry.execute(
            tool_name, arguments, confirmed=tool_name in confirmed
        )
        if executed.status == "confirmation_required":
            record = {
                "tool": tool_name,
                "status": "confirmation_required",
                "confirmation_required": True,
                "confirmation_message": executed.confirmation_message,
            }
            return record, (
                f"{executed.confirmation_message} Say 'yes' or tap confirm and I'll do it."
            )
        if executed.status == "failed":
            record = {
                "tool": tool_name,
                "status": "error",
                "error": executed.error,
                "confirmation_required": False,
            }
            return record, executed.error or "That didn't work."
        record = {
            "tool": tool_name,
            "status": "ok",
            "result": executed.result,
            "confirmation_required": False,
        }
        return record, _describe_tool_result(tool_name, executed.result)

    _COMPACT_PROMPT = (
        "Summarize this conversation excerpt into 3-6 terse bullet facts "
        "(decisions, names, preferences, open items). No chit-chat, no preamble:\n\n{excerpt}"
    )

    async def _maybe_compact(self, conversation_id: UUID) -> None:
        """Fold the oldest turns into a rolling summary when history grows long."""
        settings = get_settings()
        max_messages = settings.MAX_CONTEXT_MESSAGES
        conversation = self._conversations.get_or_create(conversation_id)
        if len(conversation.messages) <= max_messages * 2:
            return
        drop = conversation.messages[: -max_messages:]
        excerpt = "\n".join(
            f"{m.role.value}: {m.content}" for m in drop
        )[:6000]
        try:
            chunks: list[str] = []
            async for chunk in self._llm_provider().generate(
                messages=[{
                    "role": "user",
                    "content": self._COMPACT_PROMPT.format(excerpt=excerpt),
                }],
                temperature=0.1,
                max_tokens=400,
            ):
                chunks.append(chunk)
            summary = "".join(chunks).strip()
        except Exception as exc:  # noqa: BLE001 — compaction is best-effort
            logger.debug("Conversation compaction skipped: %s", exc)
            return
        if summary:
            self._conversations.compact(
                conversation_id, summary, keep_last_n=max_messages
            )

    def _build_llm_messages(self, text: str, conversation_id: UUID) -> list[dict]:
        """Build the message list for an LLM reply (system prompt first).

        The system prompt goes in the messages list itself — no provider's
        ``generate()`` accepts a ``system_prompt`` keyword, so passing one
        raised TypeError and every conversational turn failed.
        """
        history = self._conversations.get_or_create(conversation_id)
        max_messages = get_settings().MAX_CONTEXT_MESSAGES
        recent = history.messages[-max_messages:]
        messages = [
            {"role": "system", "content": build_system_prompt()},
        ]
        if history.summary:
            messages.append({
                "role": "system",
                "content": f"Earlier in this conversation: {history.summary}",
            })
        messages.extend(
            {"role": m.role.value, "content": m.content} for m in recent
        )
        messages.append({"role": "user", "content": text})
        return messages

    async def _ask_llm(self, text: str, conversation_id: UUID) -> str:
        provider = self._llm_provider()
        await self._maybe_compact(conversation_id)
        messages = self._build_llm_messages(text, conversation_id)
        chunks: list[str] = []
        async for chunk in provider.generate(messages=messages):
            chunks.append(chunk)
        return "".join(chunks).strip()

    async def _ask_llm_stream(
        self, text: str, conversation_id: UUID, provider: str | None = None
    ):
        """
        Yield LLM tokens for one reply (same prompt as :meth:`_ask_llm`).

        ``provider`` overrides the brain for this turn (live conversation
        uses the Nemotron cloud brain when configured). The turn steps
        down a fallback chain instead of failing: the requested brain,
        then the Gemini free tier, then the default local brain (Ollama).
        A brain is only abandoned if it fails *before* yielding anything
        — switching mid-sentence would garble the reply. On a 429 the
        turn backs off briefly before stepping down, so a free tier is
        never hammered. One person's voice use stays far under
        Nemotron's ~40 requests/min free tier, so the chain is a safety
        net, not a routine path.
        """
        await self._maybe_compact(conversation_id)
        messages = self._build_llm_messages(text, conversation_id)
        candidates: list[str | None] = []
        if provider:
            candidates.append(provider)
            if provider != "gemini":
                candidates.append("gemini")
            candidates.append(None)  # None = default local brain
        else:
            candidates.append(None)
        last_error: Exception | None = None
        for candidate in candidates:
            try:
                brain = (
                    self._llm_provider()
                    if candidate is None
                    else get_llm_provider(candidate)
                )
            except Exception as exc:  # noqa: BLE001 — try the next brain
                logger.warning(
                    "Live LLM provider %s unavailable (%s), trying next brain",
                    candidate or "default", exc,
                )
                last_error = exc
                continue
            yielded = False
            try:
                async for chunk in brain.generate(messages=messages):
                    yielded = True
                    yield chunk
                return
            except RateLimitError as exc:
                last_error = exc
                logger.warning(
                    "Live LLM provider %s rate-limited, backing off before "
                    "stepping down the chain",
                    candidate or "default",
                )
                await asyncio.sleep(get_settings().LIVE_FALLBACK_BACKOFF_S)
            except Exception as exc:  # noqa: BLE001 — try the next brain
                if yielded:
                    raise
                last_error = exc
                logger.warning(
                    "Live LLM provider %s failed before replying (%s), "
                    "trying next brain",
                    candidate or "default", exc,
                )
        if last_error is not None:
            raise last_error

    async def handle_text(
        self,
        text: str,
        conversation_id: UUID | None = None,
        confirmed: set[str] | None = None,
    ) -> ElsyiaTurnResult:
        """Run one text turn: intent -> tools -> LLM -> reply."""
        t_start = time.perf_counter()
        timings: dict[str, float] = {}
        confirmed_set = set(confirmed or ())
        text = (text or "").strip()
        if not text:
            return ElsyiaTurnResult(reply="I didn't catch that.", timings_ms=timings)

        conversation = self._conversations.get_or_create(conversation_id)
        self._conversations.add_message(
            conversation.conversation_id, MessageRole.USER, text
        )

        # Fast path: deterministic intent routing (no LLM round trip).
        t0 = time.perf_counter()
        routed = route_intent(text)
        timings["nlu_ms"] = (time.perf_counter() - t0) * 1000

        # Stage-2: command-like utterances that beat the regexes get one
        # local-LLM classification attempt, validated against the registry.
        if routed is None and looks_like_command(text):
            t_llm_route = time.perf_counter()
            try:
                routed = await route_with_llm(
                    text, self._llm_provider(),
                    [{"name": t["name"], "description": t["description"]}
                     for t in registry.list()],
                )
            except Exception as exc:  # noqa: BLE001 — fall back to chat
                logger.debug("Stage-2 routing failed: %s", exc)
                routed = None
            timings["nlu_llm_ms"] = (time.perf_counter() - t_llm_route) * 1000

        actions: list[dict[str, Any]] = []
        reply: str
        intent_name = routed.tool_name if routed else "none"

        if routed is not None:
            action, reply = await self._run_tool(
                routed.tool_name, routed.arguments, confirmed_set
            )
            actions.append(action)
            timings["tool_ms"] = (time.perf_counter() - t0) * 1000 - timings["nlu_ms"]
        else:
            # Conversational path: local LLM with the Elsyia persona.
            t1 = time.perf_counter()
            try:
                reply = await self._ask_llm(text, conversation.conversation_id)
            except Exception as exc:  # noqa: BLE001 — voice loop must not die
                logger.error("Elsyia LLM call failed: %s", exc)
                reply = (
                    "My local model isn't reachable right now. "
                    "Make sure Ollama is running and try again."
                )
            timings["llm_ms"] = (time.perf_counter() - t1) * 1000

        if not reply.strip():
            reply = "Done."
        self._conversations.add_message(
            conversation.conversation_id, MessageRole.ASSISTANT, reply
        )
        timings["total_ms"] = (time.perf_counter() - t_start) * 1000
        # Background memory consolidation: durable facts from this turn go
        # to the pending-review queue. Fire-and-forget — never blocks the turn.
        try:
            asyncio.get_running_loop()
            asyncio.create_task(
                maybe_consolidate(
                    text, reply, self._llm_provider, get_memory_store,
                )
            )
        except RuntimeError:
            pass  # no running loop (e.g. called from sync test harness)
        logger.info(
            "Elsyia turn: intent=%s total_ms=%.0f",
            intent_name,
            timings["total_ms"],
        )
        return ElsyiaTurnResult(
            transcript=text,
            reply=reply,
            conversation_id=str(conversation.conversation_id),
            intent=intent_name,
            actions=actions,
            timings_ms={k: round(v, 1) for k, v in timings.items()},
        )

    async def handle_text_stream(
        self,
        text: str,
        conversation_id: UUID | None = None,
        confirmed: set[str] | None = None,
        provider: str | None = None,
    ):
        """
        Streaming version of :meth:`handle_text` for live conversation.

        Yields event dicts:
        - ``{"type": "token", "text": ...}`` — LLM tokens, as generated.
        - ``{"type": "done", "reply": ..., "intent": ..., "actions": [...],
          "timings_ms": {...}}`` — exactly one, last, with the full reply.

        Tool-routed turns yield no tokens, just the single ``done`` event
        with the spoken tool reply — same behaviour as :meth:`handle_text`,
        only streamed. History and background consolidation work the same.
        """
        t_start = time.perf_counter()
        timings: dict[str, float] = {}
        confirmed_set = set(confirmed or ())
        text = (text or "").strip()
        conversation = self._conversations.get_or_create(conversation_id)
        conv_id = conversation.conversation_id
        if not text:
            yield {
                "type": "done",
                "reply": "I didn't catch that.",
                "intent": "none",
                "actions": [],
                "timings_ms": timings,
                "conversation_id": str(conv_id),
            }
            return

        self._conversations.add_message(conv_id, MessageRole.USER, text)

        t0 = time.perf_counter()
        routed = route_intent(text)
        timings["nlu_ms"] = (time.perf_counter() - t0) * 1000
        if routed is None and looks_like_command(text):
            t_llm_route = time.perf_counter()
            try:
                routed = await route_with_llm(
                    text, self._llm_provider(),
                    [{"name": t["name"], "description": t["description"]}
                     for t in registry.list()],
                )
            except Exception as exc:  # noqa: BLE001 — fall back to chat
                logger.debug("Stage-2 routing failed: %s", exc)
                routed = None
            timings["nlu_llm_ms"] = (time.perf_counter() - t_llm_route) * 1000

        actions: list[dict[str, Any]] = []
        reply: str
        intent_name = routed.tool_name if routed else "none"

        if routed is not None:
            action, reply = await self._run_tool(
                routed.tool_name, routed.arguments, confirmed_set
            )
            actions.append(action)
            timings["tool_ms"] = (time.perf_counter() - t0) * 1000 - timings["nlu_ms"]
        else:
            t1 = time.perf_counter()
            parts: list[str] = []
            try:
                async for token in self._ask_llm_stream(text, conv_id, provider=provider):
                    parts.append(token)
                    yield {"type": "token", "text": token}
            except Exception as exc:  # noqa: BLE001 — voice loop must not die
                logger.error("Elsyia LLM stream failed: %s", exc)
                parts = [
                    "My local model isn't reachable right now. "
                    "Make sure Ollama is running and try again."
                ]
                yield {"type": "token", "text": parts[0]}
            reply = "".join(parts).strip()
            timings["llm_ms"] = (time.perf_counter() - t1) * 1000

        if not reply.strip():
            reply = "Done."
        self._conversations.add_message(conv_id, MessageRole.ASSISTANT, reply)
        timings["total_ms"] = (time.perf_counter() - t_start) * 1000
        try:
            asyncio.get_running_loop()
            asyncio.create_task(
                maybe_consolidate(
                    text, reply, self._llm_provider, get_memory_store,
                )
            )
        except RuntimeError:
            pass  # no running loop (e.g. called from sync test harness)
        logger.info(
            "Elsyia stream turn: intent=%s total_ms=%.0f",
            intent_name,
            timings["total_ms"],
        )
        yield {
            "type": "done",
            "reply": reply,
            "intent": intent_name,
            "actions": actions,
            "timings_ms": {k: round(v, 1) for k, v in timings.items()},
            "conversation_id": str(conv_id),
        }

    async def handle_voice(
        self,
        audio: bytes,
        conversation_id: UUID | None = None,
        confirmed: set[str] | None = None,
    ) -> ElsyiaTurnResult:
        """Run one voice turn: STT -> handle_text. TTS stays a client call.

        STT failures return a graceful turn instead of a raw 500 — the
        voice loop must never die on a transcription error.
        """
        t0 = time.perf_counter()
        stt = get_stt_provider()
        try:
            # transcribe() is a coroutine — await it directly. (Do NOT wrap
            # it in asyncio.to_thread: that returns the coroutine object
            # itself, un-awaited, and every voice turn failed.)
            transcript = await stt.transcribe(audio)
        except Exception as exc:  # noqa: BLE001 — STT must not kill the turn
            logger.error("Elsyia STT failed: %s", exc)
            stt_ms = (time.perf_counter() - t0) * 1000
            return ElsyiaTurnResult(
                transcript="",
                reply=(
                    "I couldn't make out that audio. "
                    "Check the microphone and try again."
                ),
                conversation_id=str(conversation_id) if conversation_id else "",
                intent="none",
                timings_ms={"stt_ms": round(stt_ms, 1)},
            )
        stt_ms = (time.perf_counter() - t0) * 1000
        result = await self.handle_text(text=transcript, conversation_id=conversation_id, confirmed=confirmed)
        result.transcript = transcript
        result.timings_ms["stt_ms"] = round(stt_ms, 1)
        return result


_elsyia_loop: ElsyiaLoop | None = None


def get_elsyia_loop() -> ElsyiaLoop:
    global _elsyia_loop
    if _elsyia_loop is None:
        _elsyia_loop = ElsyiaLoop()
    return _elsyia_loop

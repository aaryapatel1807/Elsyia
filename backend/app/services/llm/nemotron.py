"""NVIDIA Nemotron LLM provider — Elysia's free cloud brain.

Uses NVIDIA Build's free API (build.nvidia.com): an OpenAI-compatible
``/chat/completions`` endpoint, no credit card, free Developer Program
account. The API key (starts ``nvapi-``) comes from Aarya's own NVIDIA
account and lives in the ``NVIDIA_API_KEY`` env var — never committed.

Free-tier limits are about 40 requests/min and up to 10,000/day, far
more than one person's voice use. Catches, all disclosed to Aarya when
he chose this: trial terms are development/testing only (not
production), NVIDIA may use prompts/outputs to improve its models,
and free endpoints can be retired — so the live loop falls back to
Gemini, then to the local Ollama model, if Nemotron fails before it
says anything (see ElsyiaLoop._ask_llm_stream). A 429 raises
RateLimitError so the loop backs off instead of hammering the tier.

Default model ``nvidia/nemotron-3.5-lightning-30b-a3b`` is the speed
pick: a reasoning model built for low latency. If that model id is
unavailable on the account (400/404), the provider retries once with
the Nemotron Nano model ``nvidia/nemotron-nano-9b-v2`` and sticks
with it for the rest of the session.
"""

from __future__ import annotations

import json
from typing import AsyncGenerator, Optional

import httpx

from app.core import LLMError, RateLimitError, get_logger
from app.services.llm.base import LLMProvider

logger = get_logger("llm.nemotron")

DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1"
DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
DEFAULT_FALLBACK_MODEL = "nvidia/nemotron-nano-9b-v2"


class NemotronProvider(LLMProvider):
    """Stream chat completions through NVIDIA Build's free API."""

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        model: str = DEFAULT_MODEL,
        fallback_model: str = DEFAULT_FALLBACK_MODEL,
    ) -> None:
        if not api_key.strip():
            raise LLMError(
                "NVIDIA API key is not configured — set NVIDIA_API_KEY "
                "(free key from build.nvidia.com)",
                provider="nemotron",
            )
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.fallback_model = fallback_model
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(45.0, connect=5.0))

    async def generate(
        self,
        messages: list[dict],
        temperature: float = 0.7,
        max_tokens: Optional[int] = None,
    ) -> AsyncGenerator[str, None]:
        try:
            async for chunk in self._stream_with_model(
                self.model, messages, temperature, max_tokens
            ):
                yield chunk
        except _ModelNotAvailable:
            if self.model == self.fallback_model:
                raise LLMError(
                    f"Nemotron model {self.model} is not available on this account",
                    provider="nemotron",
                )
            logger.warning(
                "Nemotron model %s unavailable on this account, "
                "switching to %s for the rest of the session",
                self.model, self.fallback_model,
            )
            self.model = self.fallback_model
            async for chunk in self._stream_with_model(
                self.model, messages, temperature, max_tokens
            ):
                yield chunk

    async def _stream_with_model(
        self,
        model: str,
        messages: list[dict],
        temperature: float = 0.7,
        max_tokens: Optional[int] = None,
    ) -> AsyncGenerator[str, None]:
        payload = {
            "model": model,
            "messages": messages,
            "stream": True,
            "temperature": temperature,
            "max_tokens": max_tokens or 512,
        }
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        try:
            async with self.client.stream(
                "POST",
                f"{self.base_url}/chat/completions",
                headers=headers,
                json=payload,
            ) as response:
                if response.status_code == 429:
                    retry_after = response.headers.get("retry-after")
                    raise RateLimitError(
                        "Nemotron free tier rate limit hit (429)",
                        details={
                            "provider": "nemotron",
                            "retry_after": retry_after,
                        },
                    )
                if response.status_code in (400, 404):
                    # The payload is well-formed, so a 400/404 from this
                    # endpoint means the model id is not on the account.
                    body = (await response.aread()).decode("utf-8", errors="replace")
                    logger.warning(
                        "Nemotron returned %s for model %s: %s",
                        response.status_code, model, body[:300],
                    )
                    raise _ModelNotAvailable(model)
                if response.status_code != 200:
                    body = (await response.aread()).decode("utf-8", errors="replace")
                    raise LLMError(
                        f"Nemotron returned status {response.status_code}",
                        provider="nemotron",
                        details={"body": body[:1000]},
                    )
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        event = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    content = event.get("choices", [{}])[0].get("delta", {}).get("content")
                    if content:
                        yield content
        except httpx.TimeoutException as exc:
            raise LLMError("Nemotron request timed out", provider="nemotron") from exc
        except httpx.HTTPError as exc:
            raise LLMError(f"Nemotron request failed: {exc}", provider="nemotron") from exc

    async def get_available_models(self) -> list[str]:
        """Return the configured Nemotron model (no public list endpoint)."""
        return [self.model]

    async def cleanup(self) -> None:
        """Close the HTTP client."""
        await self.client.aclose()


class _ModelNotAvailable(Exception):
    """Internal: the requested model id is not on this NVIDIA account."""

    def __init__(self, model: str) -> None:
        super().__init__(f"Model {model} not available")
        self.model = model

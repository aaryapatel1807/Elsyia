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
the local Ollama model if Nemotron fails before it says anything.

Default model ``nvidia/nemotron-3.5-lightning-30b-a3b`` is the speed
pick: a reasoning model built for low latency.
"""

from __future__ import annotations

import json
from typing import AsyncGenerator, Optional

import httpx

from app.core import LLMError, get_logger
from app.services.llm.base import LLMProvider

logger = get_logger("llm.nemotron")

DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1"
DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"


class NemotronProvider(LLMProvider):
    """Stream chat completions through NVIDIA Build's free API."""

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        model: str = DEFAULT_MODEL,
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
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(45.0, connect=5.0))

    async def generate(
        self,
        messages: list[dict],
        temperature: float = 0.7,
        max_tokens: Optional[int] = None,
    ) -> AsyncGenerator[str, None]:
        payload = {
            "model": self.model,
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

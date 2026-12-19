"""USD per 1M tokens (input, cached input, output). Used for budgets; update when prices change."""

from __future__ import annotations

PRICES: dict[str, tuple[float, float]] = {
    # Published list prices as found 2026-12-18 (check https://openai.com/api/pricing/ when they change).
    "gpt-5.5-pro": (30.00, 180.00),
    "gpt-5.5": (5.00, 30.00),
    "gpt-5.4-mini": (0.75, 4.50),
    "gpt-5.4-nano": (0.20, 1.25),
    "gpt-4.1": (2.00, 8.00),
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4.1-nano": (0.10, 0.40),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-5-mini": (0.25, 2.00),
    "gpt-5-nano": (0.05, 0.40),
    "text-embedding-3-small": (0.02, 0.0),
    "text-embedding-3-large": (0.13, 0.0),
}
_FALLBACK = (2.50, 10.00)  # unknown model: assume an expensive one, so budgets stay safe


# Prompt-cache price (USD / 1M input tokens) for the part of a prompt OpenAI served from its cache: a tool loop resends
# the same growing conversation, so most of each turn's input is cached.
CACHED: dict[str, float] = {
    "gpt-5.5": 0.50,
    "gpt-5.4-mini": 0.075,
    "gpt-5.4-nano": 0.02,
    "gpt-4.1": 0.50,
    "gpt-4.1-mini": 0.10,
    "gpt-4.1-nano": 0.025,
    "gpt-4o-mini": 0.075,
    "gpt-5-mini": 0.025,
    "gpt-5-nano": 0.005,
}


def cost_usd(model: str, input_tokens: int, output_tokens: int, cached_tokens: int = 0) -> float:
    # The longest matching prefix: "gpt-5.5-pro" is not priced as "gpt-5.5", "gpt-4.1-mini" not as "gpt-4.1".
    key = max((k for k in PRICES if model.startswith(k)), key=len, default=None)
    inp, out = PRICES[key] if key else _FALLBACK
    cached = min(max(cached_tokens, 0), input_tokens)
    cached_price = CACHED.get(key or "", inp)
    return ((input_tokens - cached) * inp + cached * cached_price + output_tokens * out) / 1_000_000

"""USD per 1M tokens (input, cached input, output). Used for budgets; update when prices change."""

from __future__ import annotations

PRICES: dict[str, tuple[float, float]] = {
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4.1-nano": (0.10, 0.40),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-5-mini": (0.25, 2.00),
    "gpt-5-nano": (0.05, 0.40),
}
_FALLBACK = (2.50, 10.00)  # unknown model: assume an expensive one, so budgets stay safe


def cost_usd(model: str, input_tokens: int, output_tokens: int) -> float:
    key = next((k for k in PRICES if model.startswith(k)), None)
    inp, out = PRICES[key] if key else _FALLBACK
    return (input_tokens * inp + output_tokens * out) / 1_000_000

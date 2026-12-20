"""Knowledge cards: what the AI knows about WaroTrans (traffic, robots, configuration, error codes).

Two kinds, both kept in this repository under `knowledge/`:
- curated/*.md   written by hand from the code (YAML front matter + markdown body);
- generated/*.json  extracted from the code by tools/gen_knowledge.py (reason codes, config keys, event types…).
Cards are reference material, never evidence: an investigation cites evidence ids, and names the cards it used.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from pathlib import Path

import yaml
from pydantic import BaseModel, Field

log = logging.getLogger(__name__)


def _find_root() -> Path:
    """The repository's knowledge/ folder. In a container the package is installed in site-packages, far from it: the
    image copies the folder and names it in AI_KNOWLEDGE_DIR (prod until 2026-12-20 had no card at all, silently)."""
    if env := os.environ.get("AI_KNOWLEDGE_DIR", "").strip():
        return Path(env)
    return Path(__file__).resolve().parents[3] / "knowledge"


KNOWLEDGE_ROOT = _find_root()
_FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n(.*)\Z", re.S)


class Card(BaseModel):
    id: str
    title: str
    kind: str = "concept"            # concept | config | reason-code | event-type | enum | failure-code …
    subsystem: str = ""
    keys: list[str] = Field(default_factory=list)
    body: str
    sources: list[str] = Field(default_factory=list)
    origin: str = "curated"          # curated | generated

    def text(self) -> str:
        """What is searched and embedded."""
        return f"{self.title}\n{self.subsystem} {self.kind}\nkeys: {', '.join(self.keys)}\n{self.body}"

    def sha(self) -> str:
        return hashlib.sha256(self.text().encode()).hexdigest()[:16]


# Blind-test isolation: nothing about the Fault Injection Lab may reach the model (no scenario ids, no phantom
# reservations, no "this was injected"), or a lab journal is graded on a hint instead of on its evidence. Lines that
# mention it are dropped from every card when the cards are loaded, generated ones included (code comments leak).
LAB_HINT = re.compile(r"fault[ -]injection|\bLAB_ENABLED\b|Lab:Enabled|LabPhantom|\bphantom\b|\blab\.(?:fault|inject)|"
                      r"\b(?:IOT|NAV|MAP|TRA|OPS)-0\d\b|\bPR-01\b", re.I)


def without_lab_hints(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not LAB_HINT.search(line))


def _blind(card: Card) -> Card:
    if not LAB_HINT.search(card.text()):
        return card
    return card.model_copy(update={"title": without_lab_hints(card.title) or card.id,
                                   "keys": [k for k in card.keys if not LAB_HINT.search(k)],
                                   "body": without_lab_hints(card.body)})


def parse_markdown_card(text: str, fallback_id: str) -> Card:
    m = _FRONT.match(text.replace("\r\n", "\n"))
    if not m:
        return Card(id=fallback_id, title=fallback_id, body=text.strip())
    meta = yaml.safe_load(m.group(1)) or {}
    return Card(id=str(meta.get("id") or fallback_id), title=str(meta.get("title") or fallback_id),
                kind=str(meta.get("kind") or "concept"), subsystem=str(meta.get("subsystem") or ""),
                keys=[str(k) for k in meta.get("keys") or []], body=m.group(2).strip(),
                sources=[str(s) for s in meta.get("sources") or []], origin="curated")


def load_cards(root: Path | None = None) -> list[Card]:
    root = root or KNOWLEDGE_ROOT
    cards: dict[str, Card] = {}
    for path in sorted((root / "generated").glob("*.json")):
        if path.name == "manifest.json":
            continue
        for raw in json.loads(path.read_text(encoding="utf-8")):
            card = Card.model_validate(raw)
            if card.id.startswith("event.lab."):      # never a hint about the Fault Injection Lab
                continue
            cards[card.id] = card
    for path in sorted((root / "curated").glob("*.md")):
        card = parse_markdown_card(path.read_text(encoding="utf-8"), path.stem)
        cards[card.id] = card                          # a curated card wins over a generated one with the same id
    if not cards:
        log.error("no knowledge card in %s: investigations run without knowing how the system works", root)
    return [_blind(c) for c in cards.values()]


def knowledge_version(root: Path | None = None) -> str:
    """The code version the generated cards were extracted from, plus a hash of all cards."""
    root = root or KNOWLEDGE_ROOT
    manifest = root / "generated" / "manifest.json"
    sha = ""
    if manifest.exists():
        sha = str(json.loads(manifest.read_text(encoding="utf-8")).get("system_sha", ""))[:10]
    digest = hashlib.sha256("".join(c.sha() for c in load_cards(root)).encode()).hexdigest()[:10]
    return f"code {sha or '?'} / cards {digest}"

"""Generate knowledge cards from the WaroTrans source code (config keys, reason codes, event types, gate reasons).

The generated cards are the "what exists and where it comes from" layer of the knowledge base: they are rebuilt from
the code every time, so they can never be older than the code. The hand-written cards (knowledge/curated) explain the
mechanisms; they cite the codes listed here.

Usage (from Warotrans.AI): python tools/gen_knowledge.py [--system ../../..] [--robot ../../../../warotrans]
Writes knowledge/generated/*.json and prints a summary.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent          # Warotrans.AI
OUT = HERE / "knowledge" / "generated"


@dataclass
class Card:
    id: str
    title: str
    kind: str                     # config | reason-code | event-type | gate-reason | failure-code | enum
    subsystem: str
    keys: list[str]
    body: str
    sources: list[str] = field(default_factory=list)
    origin: str = "generated"


# --------------------------------------------------------------------------------------------- source helpers

def rel(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.as_posix()


def comment_above(lines: list[str], idx: int, cs: bool, limit: int = 10) -> str:
    """The contiguous comment block right above line idx (C# /// and //, Python #)."""
    out: list[str] = []
    k = idx - 1
    while k >= 0 and len(out) < limit:
        s = lines[k].strip()
        if cs and (s.startswith("///") or s.startswith("//")):
            out.append(re.sub(r"^///?\s?", "", s))
        elif not cs and s.startswith("#"):
            out.append(s.lstrip("#").strip())
        elif s == "" and out:
            break
        elif s.startswith("[") and cs:      # attributes between doc and member
            pass
        else:
            break
        k -= 1
    text = " ".join(reversed(out))
    text = re.sub(r"</?(summary|para|c|see|remarks)[^>]*>", "", text)
    text = re.sub(r'<see cref="([^"]+)"\s*/>', r"\1", text)
    return re.sub(r"\s+", " ", text).strip()


def enclosing_member(lines: list[str], idx: int, cs: bool) -> str:
    pat = (re.compile(r"^\s*(public|private|internal|protected)[^=;]*\(") if cs
           else re.compile(r"^\s*def\s+(\w+)"))
    for k in range(idx, max(-1, idx - 400), -1):
        m = pat.match(lines[k])
        if m:
            if cs:
                name = re.search(r"(\w+)\s*\(", lines[k])
                return name.group(1) if name else ""
            return m.group(1)
    return ""


def snippet(lines: list[str], idx: int, before: int = 3, after: int = 2) -> str:
    lo, hi = max(0, idx - before), min(len(lines), idx + after + 1)
    return "\n".join(x.rstrip() for x in lines[lo:hi])


SKIP_DIRS = {".venv", "node_modules", "bin", "obj", "build", "install", "log", "__pycache__", ".git", "Warotrans.AI",
             "_vendor", "_vendo", "artifacts"}


def walk(root: Path, suffixes: tuple[str, ...]) -> list[Path]:
    """Source files under root, skipping build output, virtualenvs and the AI's own folder."""
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        out += [Path(dirpath) / f for f in filenames if f.endswith(suffixes)]
    return sorted(out)


def read(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8", errors="ignore").splitlines()


# --------------------------------------------------------------------------------------------- extractors

def config_cards(system: Path) -> list[Card]:
    cards: list[Card] = []
    for path in walk(system / "backend" / "src", ("Options.cs",)):
        lines = read(path)
        text = "\n".join(lines)
        cls = re.search(r"class\s+(\w+Options)\b", text)
        if not cls:
            continue
        section = re.search(r'SectionName\s*=\s*"([^"]+)"', text)
        sec = section.group(1) if section else cls.group(1).removesuffix("Options")
        entries: list[str] = []
        keys = [sec, cls.group(1)]
        for i, line in enumerate(lines):
            m = re.match(r"\s*public\s+([\w<>\[\]?,. ]+?)\s+(\w+)\s*\{\s*get;\s*(?:set|init);\s*\}\s*(?:=\s*(.+?);)?\s*$", line)
            if not m:
                continue
            typ, name, default = m.group(1), m.group(2), (m.group(3) or "(type default)")
            doc = comment_above(lines, i, cs=True)
            entries.append(f"- {sec}:{name} ({typ}, default {default}): {doc or 'no description in code'}")
            keys += [f"{sec}:{name}", f"{sec}__{name}", name]
        if not entries:
            continue
        head = comment_above(lines, next(i for i, x in enumerate(lines) if "class " + cls.group(1) in x), cs=True)
        subsystem = path.parts[path.parts.index("src") + 1] if "src" in path.parts else "backend"
        if subsystem == "Modules":
            subsystem = path.parts[path.parts.index("Modules") + 1]
        body = (f"Configuration section \"{sec}\" ({cls.group(1)}). {head}\n"
                f"Set in appsettings*.json under \"{sec}\" or as environment variables {sec}__<Key>. "
                f"These are the code defaults; the value a Host really runs with may differ.\n" + "\n".join(entries))
        cards.append(Card(id=f"config.{sec.lower().replace(':', '.')}", title=f"Configuration {sec}", kind="config",
                          subsystem=subsystem, keys=sorted(set(keys)), body=body,
                          sources=[rel(path, system)]))
    return cards


def traffic_code_cards(system: Path) -> list[Card]:
    """Every coordinator log code (Log($"code:...")), with how the Evidence classifies it, where and why it is logged."""
    traffic = system / "backend" / "src" / "Modules" / "Fleet" / "Traffic"
    classifier = {m.group(1): (m.group(2), m.group(3)) for m in re.finditer(
        r'\("([\w-]+)",\s*"([\w-]+)",\s*"(\w+)"\)', (traffic / "TrafficDecision.cs").read_text(encoding="utf-8"))}
    sites: dict[str, list[str]] = defaultdict(list)
    files: dict[str, set[str]] = defaultdict(set)
    for path in sorted(traffic.glob("*.cs")):
        lines = read(path)
        for i, line in enumerate(lines):
            for m in re.finditer(r'Log\(\$?"([a-z][a-z0-9-]+)[:"]', line):
                code = m.group(1)
                why = comment_above(lines, i, cs=True, limit=6)
                member = enclosing_member(lines, i, cs=True)
                if len(sites[code]) < 4:
                    sites[code].append(f"In {path.name} {member}(): {why or '(no comment)'}\n```\n{snippet(lines, i)}\n```")
                files[code].add(rel(path, system))
    cards = []
    for code, where in sorted(sites.items()):
        kind = classifier.get(code)
        head = (f"Traffic coordinator log code \"{code}\". "
                + (f"Reaches the evidence as a traffic.decision of kind \"{kind[0]}\", severity {kind[1]}."
                   if kind else "NOT a decision: it stays in the Host's in-memory log and never reaches the evidence."))
        cards.append(Card(id=f"traffic.code.{code}", title=f"Traffic code {code}", kind="reason-code",
                          subsystem="traffic", keys=[code], body=head + "\n" + "\n".join(where),
                          sources=sorted(files[code])))
    return cards


def quarantine_reason_cards(system: Path) -> list[Card]:
    traffic = system / "backend" / "src" / "Modules" / "Fleet" / "Traffic"
    sites: dict[str, list[str]] = defaultdict(list)
    for path in sorted(traffic.glob("*.cs")):
        lines = read(path)
        for i, line in enumerate(lines):
            for m in re.finditer(r'Quarantine\(\s*\w+\s*,\s*\$?"([A-Z_:]+)', line):
                reason = m.group(1).rstrip(":")
                if len(sites[reason]) < 4:
                    sites[reason].append(f"{path.name} {enclosing_member(lines, i, cs=True)}(): "
                                         f"{comment_above(lines, i, cs=True, limit=6) or '(no comment)'}\n```\n{snippet(lines, i, 4, 1)}\n```")
    return [Card(id=f"traffic.quarantine.{r}", title=f"Quarantine reason {r}", kind="reason-code", subsystem="traffic",
                 keys=[r, f"quarantine:{r}"],
                 body=f"The traffic coordinator quarantines a robot with reason {r} (phase Quarantined, waiting reason "
                      f"QuarantinedPeer for others; the robot's cells stay held). Where:\n" + "\n".join(s),
                 sources=["backend/src/Modules/Fleet/Traffic/TrafficState.cs"])
            for r, s in sorted(sites.items())]


def gate_reason_cards(robot: Path) -> list[Card]:
    fleet = robot / "ros2_ws" / "src" / "warotrans_fleet" / "warotrans_fleet"
    sites: dict[str, list[str]] = defaultdict(list)
    for name in ("semantic_traffic_client.py", "cmd_vel_authority_gate.py", "safety_supervisor.py", "route_enforcer.py",
                 "recovery_guard.py", "traffic_client.py"):
        path = fleet / name
        if not path.exists():
            continue
        lines = read(path)
        for i, line in enumerate(lines):
            for m in re.finditer(r'(?:return|reason\s*=)\s*"([A-Z][A-Z0-9_]{3,})"', line):
                code = m.group(1)
                if len(sites[code]) < 3:
                    sites[code].append(f"{name} {enclosing_member(lines, i, cs=False)}(): "
                                       f"{comment_above(lines, i, cs=False, limit=5) or ''}\n```\n{snippet(lines, i, 3, 1)}\n```")
    return [Card(id=f"robot.gate.{c}", title=f"Robot motion gate reason {c}", kind="gate-reason", subsystem="robot-gate",
                 keys=[c], body=f"Reason the robot's own cmd_vel/motion gate gives for keeping the robot stopped (or "
                                f"refusing a plan): {c}. It appears in the robot's `gate` evidence events (payload.reason). "
                                f"Where it is decided:\n" + "\n".join(s),
                 sources=["warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet"])
            for c, s in sorted(sites.items())]


def failure_code_cards(system: Path) -> list[Card]:
    """Codes a Job, Step or command fails / pauses with (FailureCode, ErrorCode, MarkPaused/MarkFailed arguments)."""
    src = system / "backend" / "src" / "Modules"
    pat = re.compile(r'(?:FailureCode|ErrorCode|failureCode|errorCode|MarkPaused|MarkFailed|Fail|Pause\w*)\s*'
                     r'(?:=|\(|:)\s*"([A-Za-z][A-Za-z0-9_]{4,})"')
    sites: dict[str, list[str]] = defaultdict(list)
    files: dict[str, set[str]] = defaultdict(set)
    for path in walk(src, (".cs",)):
        lines = read(path)
        for i, line in enumerate(lines):
            for m in pat.finditer(line):
                code = m.group(1)
                if code.lower() in ("true", "false", "null"):
                    continue
                files[code].add(rel(path, system))
                if len(sites[code]) < 3:
                    sites[code].append(f"{path.name} {enclosing_member(lines, i, cs=True)}(): "
                                       f"{comment_above(lines, i, cs=True, limit=5) or ''}\n```\n{snippet(lines, i, 2, 1)}\n```")
    return [Card(id=f"code.{c}", title=f"Failure / error code {c}", kind="failure-code",
                 subsystem=_subsystem_of(files[c]), keys=[c, c.upper(), c.lower()],
                 body=f"A Job, Step, command or request can stop with code {c}. Where it is set:\n" + "\n".join(s),
                 sources=sorted(files[c])[:6])
            for c, s in sorted(sites.items())]


def _subsystem_of(files: set[str]) -> str:
    for f in sorted(files):
        m = re.search(r"Modules/(\w+)/", f)
        if m:
            return m.group(1)
    return "backend"


def event_type_cards(system: Path, robot: Path) -> list[Card]:
    """Evidence event types: who emits them and how the AI's mapper reads them."""
    mapper = HERE / "src" / "warotrans_ai" / "evidence" / "journal_mapper.py"
    mlines = read(mapper)
    mapped: dict[str, str] = {}
    for i, line in enumerate(mlines):
        for m in re.finditer(r'etype\s*(?:==|in|\.startswith\()\s*\(?"([a-z][\w.-]+)"', line):
            mapped.setdefault(m.group(1), comment_above(mlines, i + 1, cs=False, limit=4) + "\n" + snippet(mlines, i, 0, 4))
    emit: dict[str, set[str]] = defaultdict(set)
    roots = [system / "backend" / "src", robot / "ros2_ws" / "src" / "warotrans_evidence_agent",
             robot / "ros2_ws" / "src" / "warotrans_fleet"]
    for root in roots:
        if not root.exists():
            continue
        for path in walk(root, (".cs", ".py")):
            for m in re.finditer(r'"((?:robot|traffic|job|step|nav2|sensor|clock|host|staff|command|tr|lab|gate|'
                                 r'transport|recovery|camera|mqtt|map|localization|battery|safety)\.[a-z][\w.-]+)"',
                                 path.read_text(encoding="utf-8", errors="ignore")):
                emit[m.group(1)].add(rel(path, system) if system in path.parents else "robot:" + rel(path, robot))
    # Not event types: file names caught by the regex, a prefix, and the Fault Injection Lab's own markers (the
    # AI never sees lab.* events; a card about them would hint at the ground truth of lab journals).
    junk = {"job.json", "map.pgm", "map.yaml", "nav2.goal."}
    types = sorted(t for t in set(mapped) | set(emit) if t not in junk and not t.startswith("lab."))
    cards = []
    for t in types:
        body = f"Evidence event type \"{t}\".\nEmitted by: {', '.join(sorted(emit.get(t, {'(not found in code)'}))[:5])}\n"
        if t in mapped:
            body += f"How the AI maps it into evidence:\n```\n{mapped[t].strip()}\n```"
        else:
            body += "The AI's journal mapper has no special handling: it becomes a generic item."
        cards.append(Card(id=f"event.{t}", title=f"Evidence event {t}", kind="event-type",
                          subsystem=t.split(".")[0], keys=[t], body=body, sources=sorted(emit.get(t, set()))[:5]))
    return cards


def enum_cards(system: Path) -> list[Card]:
    path = system / "backend" / "src" / "Modules" / "Fleet" / "Traffic" / "SegmentedTrafficModels.cs"
    text = path.read_text(encoding="utf-8")
    cards = []
    for name in ("TrafficRobotPhase", "TrafficWaitingReason"):
        m = re.search(rf"enum\s+{name}\s*\{{([^}}]+)\}}", text)
        if m:
            values = [v.strip() for v in m.group(1).split(",") if v.strip()]
            cards.append(Card(id=f"enum.{name}", title=name, kind="enum", subsystem="traffic", keys=[name, *values],
                              body=f"{name} values: {', '.join(values)}. See the curated traffic cards for meaning.",
                              sources=[rel(path, system)]))
    return cards


# --------------------------------------------------------------------------------------------- main

def git_sha(repo: Path) -> str:
    try:
        return subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True,
                              check=True).stdout.strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return "unknown"


def detector_cards() -> list[Card]:
    """One card per AI detector rule: what it checks, its threshold and its false-positive guards (the AI's own
    rules, so the investigator knows exactly what a detector finding does and does not prove)."""
    import inspect  # noqa: PLC0415

    from warotrans_ai.detection.registry import ALL_DETECTORS  # noqa: PLC0415

    cards = []
    for d in ALL_DETECTORS:
        s = d.spec
        doc = inspect.getdoc(type(d)) or ""
        module_doc = (inspect.getdoc(inspect.getmodule(type(d))) or "").split("\n\n")[0]
        guards = "; ".join(s.false_positive_guards) or "none"
        body = (f"Detector {s.code}: {s.title}. Fault group {s.group}, subsystem {s.subsystem}, severity {s.severity}.\n"
                f"Inputs: {', '.join(s.inputs)}. Fires when: {s.threshold}. Guards against false alarms: {guards}.\n"
                "A detector finding is a rule violation verified by code: it says WHAT happened, not WHY; the cause "
                "still has to be found in the evidence." + (f"\n{doc}" if doc else "")
                + (f"\nRule family: {module_doc}" if module_doc else ""))
        cards.append(Card(id=f"detector.{s.code}", title=f"AI detector {s.code}", kind="detector",
                          subsystem=str(s.subsystem), keys=[s.code, s.code.lower()], body=body,
                          sources=[f"Warotrans.AI/{inspect.getmodule(type(d)).__name__.replace('.', '/')}.py"]))
    return cards


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--system", default=str(HERE.parents[2]))
    ap.add_argument("--robot", default=str(HERE.parents[3] / "warotrans"))
    args = ap.parse_args()
    system, robot = Path(args.system).resolve(), Path(args.robot).resolve()
    groups = {
        "config": config_cards(system),
        "traffic_codes": traffic_code_cards(system),
        "quarantine_reasons": quarantine_reason_cards(system),
        "gate_reasons": gate_reason_cards(robot),
        "failure_codes": failure_code_cards(system),
        "event_types": event_type_cards(system, robot),
        "enums": enum_cards(system),
        "detectors": detector_cards(),
    }
    OUT.mkdir(parents=True, exist_ok=True)
    manifest = {"system_sha": git_sha(system), "robot_sha": git_sha(robot), "files": {}}
    for name, cards in groups.items():
        data = json.dumps([asdict(c) for c in cards], ensure_ascii=False, indent=1)
        (OUT / f"{name}.json").write_text(data, encoding="utf-8")
        manifest["files"][name] = {"cards": len(cards), "sha256": hashlib.sha256(data.encode()).hexdigest()[:16]}
        print(f"{name:20} {len(cards):4} cards")
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()

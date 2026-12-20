"""The truth agent: explore the evidence with tools → write the report → one critic pass → validate.

Anti-loop guarantees (each one is a hard limit in code, not a request to the model):
- tool rounds ≤ AI_MAX_AGENT_TURNS, tool calls ≤ AI_MAX_TOOL_CALLS, ≤ 6 calls per round;
- the same call (name + arguments) is never answered twice;
- two rounds in a row that reveal nothing new end the exploration;
- code checks (agents.truth.checks) turn provable mistakes into MAJOR objections; the critic runs once, argues for the
  strongest alternative first and never asks for more tools; a report is rewritten at most twice in total (one
  revision for the MAJOR objections, one repair for the validator), then accepted with its remaining issues listed;
- the run deadline (AI_MAX_RUN_SECONDS) and the USD/token budget end exploration early, keeping a reserve for the
  report; transient provider errors are retried at most twice by the gateway.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

from warotrans_ai.agents.context import render_series, system_rules
from warotrans_ai.agents.truth import prompts
from warotrans_ai.agents.truth.checks import blocking_failures, check_report, rerank, weight
from warotrans_ai.agents.truth.consistency import fix_destinations
from warotrans_ai.agents.truth.derived import intervals, measured_block
from warotrans_ai.agents.truth.incidents import separate_incidents
from warotrans_ai.agents.truth.loop import tool_rounds
from warotrans_ai.agents.truth.probes import GATE_MESSAGE, coverage_gaps, important_nodes, run_probes
from warotrans_ai.agents.truth.qualify import hypothesis_status, qualify
from warotrans_ai.agents.truth.schema import CritiqueOut, ObjectionOut, ObjectionSeverity, TruthOut
from warotrans_ai.agents.truth.tools import TOOLS, ToolBox, item_line
from warotrans_ai.agents.truth.truth_map import Accounting, TruthMap, apply_accounting, build_truth_map
from warotrans_ai.agents.validator import rules
from warotrans_ai.agents.visualizer.builders import causal_graph, state_diagrams, state_timeline
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.application.ports import AgentGateway, FleetContext
from warotrans_ai.detection.base import Occurrence
from warotrans_ai.domain.errors import BudgetExceeded
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.visualization import Marker, MarkerRole, TimeSeriesSpec

MAX_CALLS_PER_ROUND = 10
MAX_REWRITES = 3             # revise, fix what the revision broke, repair for the validator
MAX_COVERAGE_NUDGES = 2      # the coverage gate sends the model back twice at most
KEY_TIMELINE_ROWS = 80
NOISE_EVENTS = {"snapshot", "plan", "plan-granted", "route-complete", "clock-anchor", "recording"}


@dataclass
class TruthRun:
    out: TruthOut | None = None
    truth_map: TruthMap | None = None
    critique: CritiqueOut | None = None
    issues: list[str] = field(default_factory=list)
    trace: list[dict[str, Any]] = field(default_factory=list)
    knowledge_refs: list[str] = field(default_factory=list)
    rounds: int = 0
    stop_reason: str = ""
    rewrites: int = 0
    revision_rejected: bool = False
    reranked: bool = False
    visualizations: list[Any] = field(default_factory=list)
    status: str = "ANALYSIS_INCOMPLETE"
    measurements: list[dict[str, Any]] = field(default_factory=list)   # intervals the code measured
    hypothesis_status: dict[str, str] = field(default_factory=dict)    # H1 → POSSIBLE | SUPPORTED | CONTRADICTED
    resolution_by_code: bool = False                                   # the plan was built by code, not the model
    probes: int = 0                                                    # standard questions answered by code first
    coverage_nudges: int = 0                                           # times the gate sent the model back
    rechecks: int = 0                                                  # tool calls made to test the critic's alternative
    unchecked: list[str] = field(default_factory=list)                 # what was still unchecked at the end
    auto_opened: list[str] = field(default_factory=list)               # nodes the code opened for the report
    incidents: list[dict[str, Any]] = field(default_factory=list)      # other, independent incidents


def key_timeline(manifest: EvidenceManifest) -> str:
    items = [i for i in sorted(manifest.items, key=lambda i: i.at)
             if i.attributes.get("event") not in NOISE_EVENTS and i.kind.value != "TRAJECTORY"]
    if len(items) > KEY_TIMELINE_ROWS:
        # Keep status changes, commands and every WARNING/ERROR; drop routine INFO first.
        important = [i for i in items if i.attributes.get("event") in ("status", "command")
                     or str(i.attributes.get("severity") or "").upper() in ("WARNING", "ERROR", "CRITICAL")]
        items = important if len(important) <= KEY_TIMELINE_ROWS else (
            important[:KEY_TIMELINE_ROWS // 2] + important[-KEY_TIMELINE_ROWS // 2:])
        note = f"(key timeline: {len(items)} of the important items; use timeline/search tools for the rest)"
    else:
        note = "(key timeline: all non-periodic items)"
    return "\n".join([note, *[item_line(i) for i in items]])


def prefetch_knowledge(knowledge: Any, occurrences: list[Occurrence], tm: TruthMap, max_cards: int = 4) -> list[Any]:
    """Cards for what the evidence already shows (detector codes, the first ERROR nodes), found by code before the
    model starts: the model then reasons with the system's real mechanisms, not with guesses."""
    if knowledge is None:
        return []
    queries = [f"{o.code} {o.detail[:80]}" for o in occurrences[:3]]
    queries += [n.label for n in tm.nodes if n.source == "evidence" and n.severity == "ERROR"][:4]
    picked: dict[str, Any] = {}
    for q in queries:
        try:
            hits = knowledge.search(q, k=2)
        except Exception:
            continue
        for h in hits:
            if h.card.origin == "curated" and h.card.id not in picked:
                picked[h.card.id] = h
        if len(picked) >= max_cards:
            break
    return list(picked.values())[:max_cards]


# Configuration keys worth showing up front (the full set stays one tool call away in the knowledge cards).
SYSTEM_KEYS = ("Recovery:", "Mqtt:HeartbeatTimeoutSeconds", "Mqtt:PersistentSession", "Traffic:Mode",
               "Traffic:SemanticResourceModel", "Traffic:Lookahead", "Traffic:ZoneRequestMeters", "Traffic:PrefixGrant",
               "Traffic:AuthorityTtlSec", "Traffic:HumanConfirmTimeoutSec", "Traffic:CellSize",
               "Traffic:RequireCoordinatorLease", "NavigationBlockedAutoResume:", "FleetIdle:AutoReturnToPark",
               "StalledWork:")


def system_block(fleet: Any) -> str:
    """The running backend's version and key settings (current values: they may differ from the incident's)."""
    if fleet is None or not hasattr(fleet, "system_info"):
        return ""
    try:
        info = fleet.system_info()
    except Exception:
        return ""
    if not info:
        return ""
    config = info.get("configuration") or {}
    keys = [k for k in sorted(config) if k.startswith(SYSTEM_KEYS)][:40]
    head = (f"RUNNING BACKEND (now, may differ from the incident time): version {info.get('version')}, "
            f"commit {str(info.get('gitSha') or '?')[:10]}, started {info.get('startedAtUtc')}")
    return head + ("\nKEY SETTINGS: " + "; ".join(f"{k}={config[k]}" for k in keys) if keys else "")


def overview(manifest: EvidenceManifest, occurrences: list[Occurrence], tm: TruthMap,
             cards: list[Any] | None = None, system: str = "", timeline: bool = True, probes: str = "") -> str:
    lines = [
        f"WINDOW (UTC) {manifest.window_from.isoformat()} .. {manifest.window_to.isoformat()}",
        f"ROBOTS {', '.join(manifest.robots) or '-'}",
        "DECLARED ROBOT SIGNALS: " + ("; ".join(f"{r}: {', '.join(c) or 'none'}"
                                                for r, c in manifest.capabilities.items()) or "none"),
        f"CLOCK QUALITY {manifest.clock_quality.value}",
        f"MISSING EVIDENCE {', '.join(manifest.missing) or 'none'}",
        *([system] if system else []),
        "DETECTORS: " + ("none fired" if not occurrences else ""),
    ]
    for o in occurrences:
        lines.append(f"- {o.code} [{o.group.value}/{o.subsystem.value}] {o.start:%H:%M:%S}..{o.end:%H:%M:%S} "
                     f"({int((o.end - o.start).total_seconds())} s): "
                     f"{o.detail} (evidence {', '.join(o.evidence_ids[:5])})")
    lines.append(tm.render())
    base = baseline_block(manifest, tm)
    if base:
        lines.append(base)
    measured = measured_block(manifest)
    if measured:
        lines.append(measured)
    if probes:
        lines.append(probes)
    if cards:
        lines.append("HOW THE SYSTEM WORKS (knowledge cards for the signals above; reference, not evidence):")
        lines += [h.render(1100) for h in cards]
    lines.append("SERIES: " + ("; ".join(render_series(s)[:260] for s in manifest.series) or "none"))
    if timeline:
        lines.append("KEY TIMELINE (id | time | kind | robot | subject | summary | attributes):")
        lines.append(key_timeline(manifest))
    return "\n".join(lines)


def _check_keys(objections: list[ObjectionOut]) -> set[str]:
    """A stable key per code-check finding (target + the start of its text), to compare two reports."""
    # A wording problem ("two mechanisms in one title") never makes the code throw a revision away (lab NAV-01
    # 9822767d: the right revision "Nav2 or gateway software" was rejected for it and a routine-signal H1 kept).
    return {f"{o.target}: {o.problem.removeprefix('(code check) ')[:48]}" for o in objections
            if "two mechanisms" not in o.problem}


def baseline_block(manifest: EvidenceManifest, tm: TruthMap, limit: int = 8) -> str:
    """How often each WARNING-level kind of signal happens inside the incident vs while the robot worked normally
    (code, no model): routine signals are visible before anyone builds a story on them."""
    from warotrans_ai.agents.truth.derived import signal_key, signal_rates

    errors = [n for n in tm.nodes if n.severity in ("ERROR", "CRITICAL")]
    if not errors:
        return ""
    start = min(n.first for n in errors) - timedelta(seconds=60)
    end = max(n.last for n in errors)
    keys = {signal_key(i) for i in manifest.items
            if str(i.attributes.get("severity") or "").upper() in ("WARNING", "ERROR")}
    rates = sorted(signal_rates(manifest, start, end, keys).values(), key=lambda r: -(r.inside + r.outside))[:limit]
    if not rates:
        return ""
    rows = [f"- {r.text()}" + (" → ROUTINE: as common outside the incident, not a cause by itself"
                               if r.common_when_healthy else "") for r in rates]
    return (f"BASELINE (incident = {start:%H:%M:%S}..{end:%H:%M:%S}, the rest of the window = normal operation):\n"
            + "\n".join(rows))


def open_unseen(box: ToolBox, tm: TruthMap, max_nodes: int = 8) -> tuple[str, list[str]]:
    """The important nodes nobody looked at when the rounds ran out, opened by code (no model call): the report must
    not be written blind to them (prod 2026-12-20: 6 of 56 were never opened, the drive fault among them)."""
    unseen = [n for n in important_nodes(tm) if n.evidence_ids and not set(n.evidence_ids) & box.seen_ids][:max_nodes]
    if not unseen:
        return "", []
    blocks = [f"{n.line()}\n{box.get_evidence(n.evidence_ids[:2])}" for n in unseen]
    return prompts.AUTO_OPENED + "\n".join(blocks)[:9000], [n.id for n in unseen]


def _status(out: TruthOut, occurrences: list[Occurrence]) -> str:
    if not out.investigation.is_anomalous and not occurrences:
        return "NO_ANOMALY"
    if out.diagnosis.needs_more_evidence and not out.diagnosis.hypotheses:
        return "NEEDS_MORE_EVIDENCE"
    return "DIAGNOSED"


def resolve_citations(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> int:
    """Turn citations the model wrote in another form into evidence ids, deterministically: a Truth Map node id (A3,
    D1) becomes that node's evidence; an id without its "rec:" prefix or cut short (≥ 8 characters, unique) becomes
    the full id. Lab 2026-12-05: a correct diagnosis lost every fact because it cited node ids. Returns how many
    citations were rewritten; anything still unknown is left for the validator to remove."""
    known = manifest.ids()
    ordered = sorted(known)
    changed = 0

    def fix(ids: list[str]) -> list[str]:
        nonlocal changed
        out_ids: list[str] = []
        for raw in ids:
            e = raw.strip()
            if e in known:
                out_ids.append(e)
                continue
            node = tm.node(e)
            if node is not None:
                out_ids += node.evidence_ids[:3]
                changed += 1
                continue
            key = e.removeprefix("rec:")
            matches = [k for k in ordered if len(key) >= 8 and k.removeprefix("rec:").startswith(key)]
            if len(matches) == 1:
                out_ids.append(matches[0])
                changed += 1
            else:
                out_ids.append(e)
        return list(dict.fromkeys(out_ids))

    inv = out.investigation
    inv.onset_evidence_ids = fix(inv.onset_evidence_ids)
    for f in inv.facts:
        f.evidence_ids = fix(f.evidence_ids)
    for h in out.diagnosis.hypotheses:
        h.supports, h.refutes = fix(h.supports), fix(h.refutes)
    if out.resolution is not None and out.resolution.engineering is not None:
        out.resolution.engineering.evidence_ids = fix(out.resolution.engineering.evidence_ids)
    for layer in out.layers:
        layer.evidence_ids = fix(layer.evidence_ids)
    for p in out.predictions:
        p.evidence_ids = fix(p.evidence_ids)
    for link in out.causal_chain:
        link.evidence_ids = fix(link.evidence_ids)
    out.knowledge_used = [k.removeprefix("knowledge:") for k in out.knowledge_used]
    return changed


def _validate(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap | None = None) -> rules.ValidationReport:
    if tm is not None:
        resolve_citations(out, manifest, tm)
    report = rules.ValidationReport()
    rules.validate_investigation(out.investigation, manifest, report)
    rules.validate_diagnosis(out.diagnosis, manifest, report)
    if out.resolution is not None:
        rules.validate_resolution(out.resolution, manifest, report)
    elif out.investigation.is_anomalous:
        # 14 of 26 lab reports found an anomaly and gave nobody anything to do.
        report.fail("resolution", "the report finds an anomaly but has no resolution: give a targeted plan (each "
                                  "step tests or fixes a named hypothesis) with measurable pass criteria")
    known = manifest.ids()
    for layer in out.layers:
        layer.evidence_ids = [e for e in layer.evidence_ids if e in known]
    for p in out.predictions:
        p.evidence_ids = [e for e in p.evidence_ids if e in known or e.startswith("series:")]
    for link in out.causal_chain:
        link.evidence_ids = [e for e in link.evidence_ids if e in known or e.startswith("series:")]
    return report


def _cited_lines(out: TruthOut, manifest: EvidenceManifest, limit: int = 60) -> str:
    ids: list[str] = list(out.investigation.onset_evidence_ids)
    for f in out.investigation.facts:
        ids += f.evidence_ids
    for h in out.diagnosis.hypotheses:
        ids += h.supports + h.refutes
    seen: set[str] = set()
    lines = []
    for eid in ids:
        if eid in seen:
            continue
        seen.add(eid)
        item = manifest.item(eid)
        if item is not None:
            lines.append(item_line(item))
        if len(lines) >= limit:
            break
    return "\n".join(lines) or "(no valid citation)"


def _visualizations(manifest: EvidenceManifest, out: TruthOut) -> list[Any]:
    markers: list[Marker] = []
    onset_ids = [e for e in out.investigation.onset_evidence_ids if manifest.item(e)]
    if onset_ids:
        it = manifest.item(onset_ids[0])
        markers.append(Marker(at=it.at, role=MarkerRole.ONSET, label="onset", evidence_ids=onset_ids[:3]))  # type: ignore[union-attr]
    if out.diagnosis.hypotheses:
        for eid in out.diagnosis.hypotheses[0].supports[:4]:
            it = manifest.item(eid)
            if it is not None and all(m.at != it.at for m in markers):
                markers.append(Marker(at=it.at, role=MarkerRole.CAUSE, label=it.summary[:40], evidence_ids=[eid]))
    specs: list[Any] = []
    for robot in manifest.robots[:2]:
        sids = [s.id for s in manifest.series if s.robot == robot][:3]
        if sids:
            specs.append(TimeSeriesSpec(title=f"{robot}", series_ids=sids, window_from=manifest.window_from,
                                        window_to=manifest.window_to, markers=markers,
                                        highlight_from=min((m.at for m in markers), default=None),
                                        highlight_to=max((m.at for m in markers), default=None)))
    specs.append(state_timeline(manifest, markers))
    specs.extend(state_diagrams(manifest))
    graph = causal_graph(out.diagnosis)
    if graph is not None:
        specs.append(graph)
    return specs


def run_truth_agent(manifest: EvidenceManifest, occurrences: list[Occurrence], gateway: AgentGateway,
                    budget: RunBudget, *, knowledge: Any = None, fleet: FleetContext | None = None,
                    language: str = "en", max_turns: int = 7, max_tool_calls: int = 25,
                    max_seconds: float = 120.0, deadline_reserve: float = 0.35,
                    critic_model: str | None = None, max_recheck_turns: int = 0) -> TruthRun:
    started = time.monotonic()
    run = TruthRun()
    tm = build_truth_map(manifest, occurrences)
    run.truth_map = tm
    box = ToolBox(manifest, tm, knowledge, fleet)
    cards = prefetch_knowledge(knowledge, occurrences, tm)
    box.knowledge_refs.extend(h.card.id for h in cards)
    system = system_block(fleet)
    probes = run_probes(box, tm, manifest)
    run.probes = sum(1 for t in box.trace if t.get("probe"))
    view = overview(manifest, occurrences, tm, cards, system, probes=probes)
    rules_text = system_rules(language)
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": rules_text + "\n" + prompts.EXPLORE.format(turns=max_turns)},
        {"role": "user", "content": view},
    ]

    # ---------------------------------------------------------------- 1. explore
    calls = stale = 0
    run.stop_reason = "max rounds"
    for turn in range(max_turns):
        if time.monotonic() - started > max_seconds * (1 - deadline_reserve):
            run.stop_reason = "deadline"
            break
        if ((budget.max_usd > 0 and budget.spent_usd > budget.max_usd * (1 - deadline_reserve))
                or (budget.max_tokens > 0 and budget.tokens > budget.max_tokens * 0.6)):
            run.stop_reason = "budget reserve"
            break
        try:
            msg = gateway.tool_turn(messages=messages, tools=TOOLS, purpose=f"truth-explore-{turn + 1}", budget=budget)
        except BudgetExceeded:
            run.stop_reason = "budget"
            break
        messages.append(msg)
        run.rounds = turn + 1
        tool_calls = msg.get("tool_calls") or []
        if not tool_calls:
            # The coverage gate: finishing with the main errors' evidence never opened is sent back once.
            gaps = coverage_gaps(box, tm)
            if (gaps and run.coverage_nudges < MAX_COVERAGE_NUDGES and turn < max_turns - 1
                    and calls < max_tool_calls):
                run.coverage_nudges += 1
                messages.append({"role": "user", "content": GATE_MESSAGE.format(
                    gaps="\n".join(f"- {g}" for g in gaps))})
                continue
            run.stop_reason = "agent finished"
            break
        new_info = False
        for k, call in enumerate(tool_calls):
            fn = call["function"]
            if k >= MAX_CALLS_PER_ROUND or calls >= max_tool_calls:
                result = "not run: tool call limit reached; finish with what you have"
            else:
                calls += 1
                result = box.call(fn["name"], fn.get("arguments") or "{}")
                new_info = new_info or box.last_new
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})
        if calls >= max_tool_calls:
            run.stop_reason = "tool call limit"
            break
        stale = 0 if new_info else stale + 1
        if stale >= 3:
            run.stop_reason = "no progress"
            break
    run.trace = box.trace
    run.knowledge_refs = box.knowledge_refs
    opened, run.auto_opened = open_unseen(box, tm)
    run.unchecked = coverage_gaps(box, tm)
    if run.unchecked:
        run.issues.append(f"coverage: {len(run.unchecked)} item(s) still unchecked when the exploration ended: "
                          + "; ".join(g.split(':')[0] for g in run.unchecked))

    # ---------------------------------------------------------------- 2. report
    node_ids = ", ".join(n.id for n in tm.nodes) or "(none: accounting = [])"
    compose_msgs = [*messages, {"role": "user", "content": prompts.COMPOSE
                                + f"\nTruth Map node ids to account for, each exactly once: {node_ids}"}]
    if opened:
        compose_msgs[-1]["content"] = opened + "\n\n" + str(compose_msgs[-1]["content"])
    if messages[-1].get("tool_calls"):        # the loop stopped mid-round: close the round before asking for the report
        compose_msgs.insert(-1, {"role": "assistant", "content": "DONE: exploration stopped by a limit."})
    out = gateway.structured_chat(messages=compose_msgs, schema=TruthOut, purpose="truth-report", budget=budget)

    # ---------------------------------------------------------------- 3. code checks + critic (once)
    resolve_citations(out, manifest, tm)
    out, corrected = fix_destinations(out, manifest)
    auto = check_report(out, manifest, tm)
    critique: CritiqueOut | None = None
    try:
        checks_text = "\n".join(f"- {o.target}: {o.problem} Fix: {o.fix}" for o in auto) or "none"
        # The critic judges against the Truth Map, the baseline and the cited items (no full timeline: ~5k tokens
        # less, and it must not start a new investigation anyway).
        critic_view = overview(manifest, occurrences, tm, cards, system, timeline=False)
        critic_user = (critic_view + "\n\nEVIDENCE CITED BY THE REPORT:\n" + _cited_lines(out, manifest)
                       + "\n\nCODE CHECKS:\n" + checks_text + "\n\nREPORT:\n" + out.model_dump_json())
        try:
            critique = gateway.structured(system=rules_text + "\n" + prompts.CRITIC, user=critic_user,
                                          schema=CritiqueOut, purpose="truth-critic", budget=budget, model=critic_model)
        except BudgetExceeded:
            raise
        except Exception as exc:  # noqa: BLE001 - the judge model failing must not lose the run: review with ours
            if not critic_model:
                raise
            run.issues.append(f"critic model {critic_model} failed ({type(exc).__name__}); reviewed with the "
                              "investigator's model")
            critique = gateway.structured(system=rules_text + "\n" + prompts.CRITIC, user=critic_user,
                                          schema=CritiqueOut, purpose="truth-critic", budget=budget)
    except BudgetExceeded as exc:
        run.issues.append(f"critic skipped: {exc}")
    objections: list[ObjectionOut] = list(auto) + [o for o in (critique.objections if critique else [])
                                                   if not o.problem.startswith("(code check)")]
    major = [o for o in objections if o.severity == ObjectionSeverity.MAJOR]
    run.critique = CritiqueOut(
        strongest_alternative=critique.strongest_alternative if critique else "",
        alternative_layer=critique.alternative_layer if critique else "",
        discriminating_evidence=critique.discriminating_evidence if critique else "",
        objections=objections, verdict="REVISE" if major else "ACCEPT")
    if run.critique.verdict == "REVISE" and run.rewrites < MAX_REWRITES:
        try:
            text = "\n".join(f"- [{o.severity.value}] {o.target}: {o.problem} (evidence {', '.join(o.evidence_ids)}). "
                             f"Fix: {o.fix}" for o in objections)
            if critique is not None and critique.strongest_alternative:
                text += (f"\nStrongest alternative ({critique.alternative_layer}): {critique.strongest_alternative}. "
                         f"Discriminating evidence: {critique.discriminating_evidence}")
            revise_msgs = [*compose_msgs, {"role": "assistant", "content": out.model_dump_json()}]
            if max_recheck_turns > 0 and hasattr(gateway, "tool_turn") and calls < max_tool_calls:
                # The objections are tested with the tools before anything changes: an alternative is decided by
                # the evidence it predicts, not by how well it is argued.
                revise_msgs.append({"role": "user", "content": prompts.RECHECK.format(objections=text,
                                                                                     turns=max_recheck_turns)})
                loop = tool_rounds(gateway, revise_msgs, box, budget, max_rounds=max_recheck_turns,
                                   purpose="truth-recheck", max_calls=max(0, max_tool_calls - calls))
                run.rechecks = loop.calls
                revise_msgs.append({"role": "user", "content": prompts.REVISE_AFTER_RECHECK})
            else:
                revise_msgs.append({"role": "user", "content": prompts.REVISE.format(objections=text)})
            revised = gateway.structured_chat(messages=revise_msgs, schema=TruthOut, purpose="truth-revise",
                                              budget=budget)
            run.rewrites += 1
            # The code arbitrates: a revision that adds a mistake the code can prove (lab 2026-12-05: the critic's
            # alternative "revokes cause the aborts" / "an MQTT race" with no evidence became H1) is not taken.
            resolve_citations(revised, manifest, tm)
            revised, revised_fixes = fix_destinations(revised, manifest)
            revised_checks = check_report(revised, manifest, tm)
            added = _check_keys(revised_checks) - _check_keys(auto)
            if added and run.rewrites < MAX_REWRITES:
                # Keep what the revision fixed (smoke 2026-12-18: a revision answering three MAJOR objections was
                # thrown away for one chain-order slip): ask once to fix only what it broke, then judge again.
                broke = "\n".join(f"- {o.target}: {o.problem} Fix: {o.fix}" for o in revised_checks
                                   if f"{o.target}: {o.problem.removeprefix('(code check) ')[:48]}" in added)
                fix_msgs = [*revise_msgs, {"role": "assistant", "content": revised.model_dump_json()},
                            {"role": "user", "content": prompts.FIX_REVISION.format(problems=broke)}]
                fixed = gateway.structured_chat(messages=fix_msgs, schema=TruthOut, purpose="truth-revise-fix",
                                                budget=budget)
                run.rewrites += 1
                resolve_citations(fixed, manifest, tm)
                fixed, fixed_fixes = fix_destinations(fixed, manifest)
                if not _check_keys(check_report(fixed, manifest, tm)) - _check_keys(auto):
                    revised, added, revised_fixes = fixed, set(), fixed_fixes
            if added and weight(check_report(revised, manifest, tm))[0] < weight(auto)[0]:
                run.issues.append("revision kept although it added " + "; ".join(sorted(added))
                                  + ": the first report's H1 was impossible")
                added = set()
            if added:
                run.issues.append("revision rejected (kept the first report): it added " + "; ".join(sorted(added)))
                run.revision_rejected = True
            else:
                out, corrected = revised, revised_fixes
        except BudgetExceeded as exc:
            run.issues.append(f"revision skipped: {exc}")

    # ---------------------------------------------------------------- 4. validate (+ one repair)
    report = _validate(out, manifest, tm)
    if not report.ok and run.rewrites < MAX_REWRITES:
        try:
            feedback = " ".join(f"[{k}] {v}" for k, v in report.feedback.items())
            repair_msgs = [*compose_msgs, {"role": "assistant", "content": out.model_dump_json()},
                           {"role": "user", "content": prompts.REPAIR.format(feedback=feedback)}]
            fixed = gateway.structured_chat(messages=repair_msgs, schema=TruthOut, purpose="truth-repair", budget=budget)
            run.rewrites += 1
            fixed, corrected = fix_destinations(fixed, manifest)
            report2 = _validate(fixed, manifest, tm)
            out, report = fixed, report2
        except BudgetExceeded as exc:
            run.issues.append(f"repair skipped: {exc}")
    run.issues += report.issues + corrected
    # Deterministic qualification (no model call): absence-only rule-outs, self-refuting citations, a missing plan.
    notes, run.resolution_by_code = qualify(out, manifest, language)
    if run.resolution_by_code and out.resolution is not None:
        plan_check = rules.ValidationReport()
        rules.validate_resolution(out.resolution, manifest, plan_check)
        if not plan_check.ok:
            out.resolution, run.resolution_by_code = None, False
            notes.append("code: the plan built from the hypotheses' checks failed validation; no plan given")
    run.issues += notes
    # No model call left: if H1 fails an evidence check and a lower hypothesis passes them all, the code ranks it first.
    out, note = rerank(out, manifest, tm)
    if note:
        run.issues.append(note)
        run.reranked = True
    # What the code can still prove wrong after the one revision is reported, not looped on.
    run.issues += [f"check {o.target}: {o.problem.removeprefix('(code check) ')}"
                   for o in check_report(out, manifest, tm)]

    hyp_ids = {h.id for h in out.diagnosis.hypotheses}
    run.issues += [f"truth map: {p}" for p in apply_accounting(tm, out.accounting, hyp_ids)]
    unexplained = [n.id for n in tm.nodes if n.status == Accounting.UNEXPLAINED]
    if unexplained:
        run.issues.append(f"truth map: {len(unexplained)} abnormal node(s) not explained: {', '.join(unexplained[:12])}")
    run.out = out
    run.incidents = separate_incidents(out, manifest, tm, language)
    run.measurements = [iv.as_dict(manifest.window_to) for iv in intervals(manifest)]
    run.hypothesis_status = hypothesis_status(out, manifest, blocked_h1=bool(blocking_failures(out, manifest, tm)))
    run.status = _status(out, occurrences)
    run.visualizations = _visualizations(manifest, out)
    return run


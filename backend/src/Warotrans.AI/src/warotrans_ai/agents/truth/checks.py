"""Checks of a report done by code before (and after) the critic: objections nobody can talk away.

Lab 2026-12-05: the model critic accepted 24 of 24 reports, including one that blamed routine REPLAN revokes for Nav2
aborts and one that blamed an obstacle no sensor saw. These checks find such mistakes from the evidence itself; each
failing check becomes a MAJOR objection that the one revision must answer. They never ask for more tool calls.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any

from warotrans_ai.agents.report_schema import HypothesisOut
from warotrans_ai.agents.truth.consistency import false_all_clear, late_cause
from warotrans_ai.agents.truth.derived import MUST_EXPLAIN, signal_key, signal_rates
from warotrans_ai.agents.truth.incidents import WHAT, false_causes, false_links, node_family
from warotrans_ai.agents.truth.schema import ObjectionOut, ObjectionSeverity, PredictionOutcome, TruthOut
from warotrans_ai.agents.truth.truth_map import TruthMap
from warotrans_ai.domain.evidence import EvidenceManifest

EARLY_SLACK = timedelta(seconds=5)
CONTEXT_BEFORE = timedelta(seconds=60)
LONG_VIOLATION_S = 60.0                 # a detector span this long is a main disruption, not a side note
DISMISSED = ("EXPECTED", "UNRELATED", "UNEXPLAINED")
# Event words too general to count as "H1 blames this signal by name".
GENERIC_WORDS = {"status", "command", "assignment", "snapshot", "clock", "recording", "result", "issued", "running",
                 "executing", "completed", "ack_accepted", "plan", "gate", "lost"}

# H1 claims a mechanism (left) → the evidence must mention at least one of these somewhere (right).
CLAIMS: dict[str, tuple[str, str]] = {
    "an obstacle": (r"obstacle|vật cản|chướng ngại|bị cản",
                    r"obstacle|costmap|collision|bumper|\bscan\b|lidar|laser|person|blocked_by"),
    "a network or MQTT link problem": (r"wi-?fi|\bnetwork\b|mạng|mqtt|disconnect|mất kết nối|link down|ngắt kết nối",
                                       r"offline|mqtt|link|disconnect|rssi|wifi|broker|heartbeat|reconnect|online"),
    "a clock problem": (r"\bclock\b|đồng hồ|time jump|nhảy thời gian", r"clock|offset_ms|time.?jump"),
    "a hardware/motor fault": (r"hardware|phần cứng|\bmotor|động cơ|bánh xe",
                               r"motor|\bdrive|hardware|e-?stop|current|breakdown|battery|safety"),
    "a map/bundle mismatch": (r"\bmap\b|bản đồ|fingerprint|bundle", r"\bmap|fingerprint|bundle"),
    "a localization problem": (r"locali[sz]|định vị|amcl", r"locali|amcl|pose_valid|covariance|pose.?jump|initialpose"),
    # Lab 2026-12-05 IOT-01: H1 blamed "CPU overload on the robot" for an MQTT drop; nothing measured the CPU.
    "a CPU/load problem": (r"\bcpu\b|quá tải|overload|high load|tải cao|tải hệ thống", r"\bcpu|load_?avg|loadavg|throttl"),
    # Not "state kept in memory" (lab OPS-01: a Host restart loses in-memory traffic state, which is right).
    "a memory problem": (r"out of memory|\boom\b|memory leak|rò rỉ bộ nhớ|hết bộ nhớ|thiếu bộ nhớ|hết ram|thiếu ram",
                         r"memory|\bram\b|\boom\b|swap"),
    "a battery/power problem": (r"battery|\bpin\b|power supply|nguồn điện|điện áp|voltage",
                                r"battery|soc|voltage|power"),
    "overheating": (r"overheat|quá nhiệt|nhiệt độ cao|temperature", r"temperat|thermal|overheat"),
    "a Wi-Fi signal problem": (r"rssi|signal strength|sóng wi-?fi|tín hiệu wi-?fi|cường độ sóng", r"rssi|signal|wifi"),
    "a firmware problem": (r"firmware", r"firmware"),
}


# A derived fact rules out some mechanisms outright: H1 naming one of them is contradicted by code-checked evidence.
DERIVED_RULES_OUT: dict[str, tuple[str, str]] = {
    "derived:command-not-started": (
        r"traffic|giao thông|\bgrant|cấp quyền|quyền di chuyển|reservation|coordinator|điều phối",
        "the robot never sent a Nav2 goal or a plan, so the traffic coordinator was never asked: the command stopped "
        "on the robot (gateway/command handling) before Nav2"),
}


# "gateway hoặc Nav2", "phần cứng hoặc phần mềm", "Wi-Fi or MQTT" — not "không tạo hoặc gửi goal" (two verbs).
EITHER_OR = re.compile(r"(?:gateway|nav2|phần cứng|phần mềm|hardware|software|wi-?fi|mqtt|mạng|network|lidar|motor|"
                       r"động cơ|backend|host|map|bản đồ|định vị|localization|amcl|traffic|giao thông)\)?\s+(?:hoặc|or)\s",
                       re.I)


def _obj(target: str, problem: str, ids: list[str], fix: str) -> ObjectionOut:
    return ObjectionOut(severity=ObjectionSeverity.MAJOR, target=target, problem=f"(code check) {problem}",
                        evidence_ids=ids[:4], fix=fix)


def _accounts(out: TruthOut) -> dict[str, Any]:
    return {a.node_id: a for a in out.accounting}


def _h1(out: TruthOut) -> Any:
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    return hs[0] if hs else None


# Vietnamese (and other) words for the stems of routine signals, so "thu hồi quyền" names a revoke.
STEM_WORDS = {"revok": r"thu hồi|revok", "repla": r"replan|lập lại kế hoạch|tái lập|lập kế hoạch lại",
              "quara": r"cách ly|quarant", "expir": r"hết hạn|expir"}
# "…không do backend thu hồi grant" rules a mechanism out; it does not name it as the cause.
NEGATED = re.compile(r"(?:\b(?:không|not)\s+(?:phải\s+)?(?:do|vì|bởi|due to|caused by)|\bkhông phải(?:\s+là)?\s|"
                     r"\bloại trừ|\bruled out|\brather than|\binstead of)"
                     r"[^,.;()]*", re.I)


def affirmed(title: str) -> str:
    return NEGATED.sub(" ", title)


def _named(key: str, title: str) -> bool:
    """Does H1's title name this kind of signal? (the event's last word or its code, by a 5-letter stem: revoke/revoked,
    or its Vietnamese words; the event's namespace like "traffic." alone does not count)"""
    _kind, event, detail = (key.split(":", 2) + ["", ""])[:3]
    words = {w for w in (event.split(".")[-1], detail.split("-")[0]) if len(w) >= 4 and w.lower() not in GENERIC_WORDS}
    for w in words:
        stem = w[:5].lower()
        if stem in title or (stem in STEM_WORDS and re.search(STEM_WORDS[stem], title)):
            return True
    return False


def _named_known(key: str, title: str) -> bool:
    """Like _named, for the kinds of signal listed in STEM_WORDS only."""
    _kind, event, detail = (key.split(":", 2) + ["", ""])[:3]
    stems = {w[:5].lower() for w in (event.split(".")[-1], detail.split("-")[0]) if len(w) >= 4}
    return any(s in STEM_WORDS and re.search(STEM_WORDS[s], title) for s in stems)


def _haystack(manifest: EvidenceManifest) -> str:
    parts = []
    for i in manifest.items:
        a = {k: v for k, v in i.attributes.items() if k not in ("lines", "text")}  # untrusted robot text stays out
        parts.append(f"{i.summary} {a}")
    parts += [s.id for s in manifest.series]
    return "\n".join(parts).lower()


def check_report(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> list[ObjectionOut]:
    objections: list[ObjectionOut] = []
    acc = _accounts(out)
    h1 = _h1(out)
    h1_ids = set(h1.supports) if h1 is not None else set()

    # 1. A fact the code derived (F*) is direct evidence of what happened: it must be explained, not dismissed.
    #    Citing only the items it shares with other nodes (e.g. the final FAILED result) does not count.
    shared = {e for n in tm.nodes if n.source != "derived" for e in n.evidence_ids}
    for n in tm.nodes:
        # A slow resume after recovery may be a secondary anomaly or a designed wait: it needs an account, not H1.
        if n.source != "derived" or n.signature not in MUST_EXPLAIN:
            continue
        a = acc.get(n.id)
        status = getattr(a, "status", None)
        status = getattr(status, "value", status)
        if status in ("ROOT", "CONSEQUENCE") or h1_ids & (set(n.evidence_ids) - shared):
            continue
        objections.append(_obj(n.id, f"code derived {n.id}: {n.label}. The report "
                               + (f"marks it {status}" if status else "does not account for it")
                               + " and H1 does not cite it.", n.evidence_ids,
                               f"Explain {n.id}: either it is the cause's signature (ROOT of the hypothesis that "
                               "explains it) or show which earlier node causes it."))

    # 1b. …and what it rules out cannot be H1's mechanism.
    if h1 is not None:
        h1_title = affirmed(h1.title.lower())
        for n in tm.nodes:
            rule = DERIVED_RULES_OUT.get(n.signature) if n.source == "derived" else None
            if rule is not None and re.search(rule[0], h1_title):
                objections.append(_obj("H1", f"H1 blames a mechanism that {n.id} rules out: {rule[1]}.",
                                       n.evidence_ids, f"Rewrite H1 around what {n.id} shows."))

    # 2. The first ERROR in the incident is where the cause shows first; it cannot be waved away.
    errors = sorted((n for n in tm.nodes if n.severity in ("ERROR", "CRITICAL") and n.source != "detector"),
                    key=lambda n: n.first)
    first = errors[0] if errors else None
    if first is not None:
        a = acc.get(first.id)
        status = getattr(getattr(a, "status", None), "value", getattr(a, "status", None))
        apart = {nid for inc in out.separate_incidents for nid in inc.node_ids}     # explained as its own incident
        if status in ("EXPECTED", "UNRELATED") and first.id not in apart:
            objections.append(_obj(first.id, f"{first.id} is the earliest error ({first.first:%H:%M:%S}: "
                                   f"{first.label}) but the report calls it {status}.", first.evidence_ids,
                                   f"Explain {first.id} as ROOT or as the CONSEQUENCE of an earlier node."))

    # 3. H1 must rest on evidence at or before the first error, unless that error is placed as a consequence.
    if h1 is not None and first is not None:
        times = [it.at for e in h1.supports if (it := manifest.item(e)) is not None]
        status = getattr(getattr(acc.get(first.id), "status", None), "value", None)
        if times and min(times) > first.first + EARLY_SLACK and status != "CONSEQUENCE" \
                and not (set(first.evidence_ids) & h1_ids):
            objections.append(_obj("H1", f"H1 cites only evidence after the first error {first.id} "
                                   f"({first.first:%H:%M:%S}); a cause must come before its effects.",
                                   first.evidence_ids,
                                   f"Find what explains {first.id} (node_context before it) or account it as a "
                                   "consequence of an earlier node."))

    # 3b. The mechanism H1 blames must show before the failure it explains, not only be cited next to it. Lab
    #     2026-12-19: H1 "localization/EKF made Nav2 cancel" — localization was lost 7 s after the cancel.
    late = late_cause(out, manifest, affirmed(h1.title)) if h1 is not None else None
    if late is not None:
        what, sign, effect = late
        objections.append(_obj("H1", f"H1 blames {what}, but its first sign ({sign.at:%H:%M:%S}) comes after the "
                               f"failure it should explain ({effect.at:%H:%M:%S}, {effect.summary[:90]}) by "
                               f"{(sign.at - effect.at).total_seconds():.0f} s; an effect cannot start first.",
                               [sign.id, effect.id],
                               "Look for what happened before that failure (who cancelled the goal and why is written "
                               "on the item); make that H1 and put the later sign down as a consequence or a separate "
                               "anomaly."))

    # 4. H1 must not rest on (or name as its cause) signals that are just as common while the robot worked normally.
    if h1 is not None and errors:
        start = min(n.first for n in errors) - CONTEXT_BEFORE
        end = max(n.last for n in errors)
        node_ids = {e for n in tm.nodes for e in n.evidence_ids}
        routine = [manifest.item(e) for e in h1.supports if e not in node_ids]
        routine = [i for i in routine if i is not None and i.kind.value not in ("TRAJECTORY",)]
        title = affirmed(f"{h1.title}".lower())
        keys = {signal_key(i) for i in routine}
        warn = {signal_key(i) for i in manifest.items
                if str(i.attributes.get("severity") or "").upper() in ("WARNING", "ERROR")}
        rates = signal_rates(manifest, start, end, keys | warn)
        common = [r for r in rates.values() if r.key in keys and r.common_when_healthy]
        # Blamed by name in H1's title (e.g. "…due to traffic grant revokes"), cited or not; or most of what H1 cites.
        # Uncited signals count only for the kinds known to be routine (revoke, replan, quarantine, expiry): a title
        # naming its own symptom ("gate closed POSE_UNKNOWN") must not be flagged because the symptom also recurs.
        named = [r for r in rates.values() if r.common_when_healthy
                 and (_named(r.key, title) if r.key in keys else _named_known(r.key, title))]
        if named or (common and len(common) * 2 >= len(keys) and len(routine) * 2 >= len(h1.supports)):
            shown = named + [r for r in common if r not in named]
            objections.append(_obj("H1", "H1 rests on signals that are as common while the robot worked "
                                   "normally as during the incident, so they cannot explain why it failed this "
                                   "time: " + "; ".join(r.text() for r in shown[:3]) + ".",
                                   [i.id for i in routine],
                                   "Treat these as routine (EXPECTED) and find what differs in the incident; if "
                                   "nothing in the evidence explains it, say so and list the missing evidence."))

    # 5. H1 must not claim a mechanism that nothing in the evidence mentions.
    if h1 is not None:
        text = affirmed(f"{h1.title}. {h1.mechanism}".lower())    # "…không phải do lỗi phần cứng" rules it out
        # What the code derived from the raw log lines (several nodes late at once: an overloaded Pi) counts as shown.
        hay = _haystack(manifest) + "\n" + "\n".join(n.label.lower() for n in tm.nodes if n.source == "derived")
        for what, (claim, needs) in CLAIMS.items():
            if re.search(claim, text) and not re.search(needs, hay):
                objections.append(_obj("H1", f"H1 claims {what}, but no evidence item mentions it.", [],
                                       f"Remove {what} from H1 or move it to unknowns / missing_evidence; H1 must "
                                       "name a mechanism the evidence shows."))

    # 5b. H1 names ONE mechanism: "gateway or Nav2" / "phần cứng hoặc phần mềm" is two hypotheses in one title.
    if h1 is not None and EITHER_OR.search(h1.title):
        objections.append(_obj("H1", f"H1 names two mechanisms in one title (\"{h1.title[:90]}\").", list(h1.supports),
                               "Make H1 the one the evidence favours and the other H2; put the check that separates "
                               "them in H1.test_to_confirm."))

    # 6. H1 needs at least two supporting items when the evidence has abnormal nodes.
    if h1 is not None and tm.nodes and len([e for e in h1.supports if manifest.item(e) is not None]) < 2:
        objections.append(_obj("H1", "H1 cites fewer than two evidence items.", [],
                               "Cite the evidence H1 rests on (at least the onset and its first effect)."))

    # 7. The longest rule violation (a detector, verified by code) is the incident's main disruption: it cannot be set
    #    aside (EXPECTED / UNRELATED / SECONDARY_ANOMALY / not accounted) while H1 explains only shorter, louder
    #    signals. Lab 2026-12-06: a 195 s hold behind an owner that is no robot was called "secondary" and a 24 s
    #    POSE_UNKNOWN became H1. Generic: any fault whose detector span dwarfs what H1 explains.
    #    An effect cannot start before its cause: a violation that began before anything H1 cites (and before the
    #    node named as its cause) is not "explained" by H1 because the report says CONSEQUENCE (TRA-01 re-run: the
    #    195 s hold, begun 65 s before H1's first item, was accounted as a consequence of the localization loss).
    if h1 is not None:
        cited = [it.at for e in h1.supports if (it := manifest.item(e)) is not None]
        h1_start = min(cited) if cited else None
        nodes_by_id = {n.id: n for n in tm.nodes}

        def credible(n: Any) -> bool:
            if set(n.evidence_ids) & h1_ids:
                return True
            a = acc.get(n.id)
            if a is None:
                return False
            cause = nodes_by_id.get(getattr(a, "cause_node_id", "") or "")
            if cause is not None and cause.first > n.first + EARLY_SLACK:
                return False
            return h1_start is None or h1_start <= n.first + EARLY_SLACK

        explained = [n for n in tm.nodes if (getattr(acc.get(n.id), "hypothesis_id", "") == h1.id
                                             and credible(n)) or set(n.evidence_ids) & h1_ids]
        # Only measured states have a duration: a group of repeated point events (3 Nav2 aborts over 154 s) is not a
        # 154 s disruption (TRA-01: that spread hid the 195 s hold from this check).
        longest_explained = max(((n.last - n.first).total_seconds() for n in explained
                                 if n.source in ("detector", "derived")), default=0.0)
        for n in tm.nodes:
            span = (n.last - n.first).total_seconds()
            if n.source != "detector" or span < LONG_VIOLATION_S or span <= 2 * longest_explained:
                continue
            status = getattr(getattr(acc.get(n.id), "status", None), "value", getattr(acc.get(n.id), "status", None))
            if (status in ("ROOT", "CONSEQUENCE") and credible(n)) or set(n.evidence_ids) & h1_ids:
                continue
            objections.append(_obj("H1", f"the longest rule violation {n.id} ({int(span)} s: {n.label[:140]}) is "
                                   f"not explained by H1 (the report calls it {status or 'nothing'}); H1 explains "
                                   f"only signals of {int(longest_explained)} s or less.", n.evidence_ids,
                                   f"Make the mechanism {n.id} names H1, or show with evidence which earlier node "
                                   f"causes {n.id} (CONSEQUENCE)."))
    # 8. "The other robot was fine" is a claim about evidence like any other.
    for robot, sentence, bad in false_all_clear(out, manifest):
        shown = "; ".join(f"{i.at:%H:%M:%S} {i.summary[:100]}" for i in bad[:3])
        objections.append(_obj("facts", f"the report calls {robot} fine (\"{sentence[:120]}\"), but it had: {shown}.",
                               [i.id for i in bad], f"Say what {robot} did have and how it differs; a finished trip "
                               "does not show that nothing happened, nor that the Host was right."))

    # 9. Two faults with separate origins told as cause and effect (prod 2026-12-20, J201226014: a deadlock "caused" a
    #    map mismatch on one robot and a drive fault on the other, 1 and 12 minutes later).
    for node, cause in false_causes(out, tm):
        fam, by = WHAT[node_family(node)], WHAT[node_family(cause)]
        objections.append(_obj(node.id, f"{node.id} ({fam}, {node.first:%H:%M:%S} {node.robot or ''}) is called a "
                               f"consequence of {cause.id} ({by}), which cannot cause it.", node.evidence_ids,
                               f"Make {node.id} ROOT of its own hypothesis and put it in separate_incidents with its "
                               "own cause, owner and first action."))
    for order, fam_key, before, ids in false_links(out, manifest, tm):
        objections.append(_obj("causal_chain", f"step {order} shows {WHAT[fam_key]}, which {WHAT[before]} cannot "
                               "cause: it is a separate incident, not a link of this chain.", ids,
                               f"Take step {order} out of the chain (the chain tells only H1's incident) and describe "
                               "it in separate_incidents."))

    # 10. A robot held behind another one waits because of that robot, not because of its own older trouble.
    objections += check_held_behind(out, tm)
    objections += check_depth(out, manifest)
    return objections


def check_held_behind(out: TruthOut, tm: TruthMap) -> list[ObjectionOut]:
    """The detector TRAFFIC_WAIT_TOO_LONG names who holds the cells. A gate closed on the waiting robot during that
    span cannot be blamed on a fault of another kind that was already over when the wait began."""
    objections: list[ObjectionOut] = []
    waits = [n for n in tm.nodes if n.signature == "detector:TRAFFIC_WAIT_TOO_LONG"]
    for a in out.accounting:
        node, cause = tm.node(a.node_id), tm.node(a.cause_node_id)
        if node is None or cause is None or "GATE_BLOCK_WITH_GRANT" not in node.signature:
            continue
        for w in waits:
            inside = (min(node.last, w.last) - max(node.first, w.first)).total_seconds()
            if (w.robot == node.robot and inside >= 0.8 * max((node.last - node.first).total_seconds(), 1.0)
                    and cause.last < w.first and node_family(cause) not in ("", "TRAFFIC")):
                objections.append(_obj(node.id, f"{node.id} is blamed on {cause.id}, which had ended at "
                                       f"{cause.last:%H:%M:%S}, before the wait began; {w.id} shows why the robot "
                                       f"stood: {w.label[:120]}.", node.evidence_ids,
                                       f"Account {node.id} as a consequence of {w.id} or of what {w.id} follows from."))
                break
    return objections


def check_depth(out: TruthOut, manifest: EvidenceManifest) -> list[ObjectionOut]:
    """Depth of the reasoning, checked by code: predictions that could have failed, a causal chain that runs forward
    in time and rests on evidence, and an answer to "why" beyond the proximate cause. Only for an anomaly."""
    objections: list[ObjectionOut] = []
    h1 = _h1(out)
    if not out.investigation.is_anomalous or h1 is None:
        return objections

    # Predictions of H1: one the evidence violates means H1 is contradicted by its own logic.
    preds = [p for p in out.predictions if p.hypothesis_id == h1.id]
    for p in preds:
        ids = sorted(_valid(p.evidence_ids, manifest))
        if p.outcome == PredictionOutcome.VIOLATED and ids:
            objections.append(_obj("H1", "H1's own prediction is violated by the evidence: "
                                         f"\"{p.expectation[:140]}\".", ids,
                                   "Rank first a hypothesis whose predictions hold, or show with evidence why these "
                                   "items do not contradict H1."))
        elif p.outcome == PredictionOutcome.CONFIRMED and not ids:
            objections.append(_obj("predictions", f"a prediction of H1 is marked CONFIRMED with no valid evidence id: "
                                                  f"\"{p.expectation[:120]}\".", [],
                                   "Cite the items that show it, or mark it NOT_TESTABLE and say what is missing."))
    if not [p for p in preds if p.outcome != PredictionOutcome.NOT_TESTABLE]:
        objections.append(_obj("predictions", "H1 has no prediction checked against the evidence: nothing in the "
                                              "report could have shown H1 wrong.", [],
                               "Give at least two consequences H1 requires (\"if H1, the evidence must show X\") and "
                               "what the evidence shows for each: CONFIRMED or VIOLATED with the item ids."))

    # The causal chain: present, observed steps cite evidence, and it never runs backwards in time.
    if not out.causal_chain:
        objections.append(_obj("causal_chain", "the report has no causal chain from the trigger to the impact.", [],
                               "List the failure path in time order — TRIGGER → MECHANISM → EFFECT/CONTAINMENT → "
                               "IMPACT — each step with the evidence that shows it (inferred=true where none does)."))
    else:
        cited: set[str] = set()
        prev_t: datetime | None = None
        prev_order = 0
        for link in sorted(out.causal_chain, key=lambda x: x.order):
            link_ids = _valid(link.evidence_ids, manifest)
            if not link.inferred and not link_ids:
                objections.append(_obj("causal_chain", f"step {link.order} (\"{link.what[:100]}\") is given as "
                                                       "observed but cites no evidence.", [],
                                       "Cite the items that show this step, or mark it inferred."))
                continue
            # A step's time: its own items (an item an earlier step already cited is context, not this step's time).
            own = [it.at for it in (manifest.item(e) for e in link_ids - cited) if it is not None]
            cited |= link_ids
            if not own:
                continue
            t = min(own)
            if prev_t is not None and t + EARLY_SLACK < prev_t:
                objections.append(_obj("causal_chain", f"the chain runs back in time: step {link.order} "
                                                       f"(\"{link.what[:80]}\") is at {t:%H:%M:%S}, before step "
                                                       f"{prev_order} at {prev_t:%H:%M:%S}; an effect cannot come "
                                                       f"before its cause.", sorted(link_ids),
                                       "Put the steps in the order they happened, or show that the later one is not "
                                       "caused by the earlier."))
            if prev_t is None or t > prev_t:
                prev_t, prev_order = t, link.order

    if out.depth is None or not out.depth.underlying_cause.strip() or not out.depth.why_not_prevented.strip():
        objections.append(_obj("depth", "the report stops at the proximate cause: it does not say why that happened "
                                        "(underlying cause) or why nothing prevented or shortened it.", [],
                               "Fill depth: proximate_cause; underlying_cause (or \"unknown: <the data that would "
                               "tell>\"); contributing_factors; why_not_prevented (which check, protection or recovery "
                               "should have acted and what it did)."))
    return objections


# H1 failures that mean "the evidence does not carry this mechanism" (not wording problems).
BLOCKING = ("claims ", "rests on signals", "rules out", "cites only evidence after", "not explained by H1",
            "prediction is violated", "an effect cannot start first")
# …and those that make H1 impossible, not only weakly supported.
IMPOSSIBLE = ("rules out", "cites only evidence after", "prediction is violated", "an effect cannot start first")


def weight(objections: list[ObjectionOut]) -> tuple[int, int, int]:
    """How wrong a report is, worst first: H1 impossible, H1 not carried by the evidence, everything else. Compares a
    revision with the report it replaces: lab 2026-12-19, a revision that put the cause back before its effect was
    thrown away for a weaker problem, and the report with the impossible cause was kept."""
    h1 = [o.problem for o in objections if o.target == "H1"]
    impossible = sum(any(b in p for b in IMPOSSIBLE) for p in h1)
    weak = sum(any(b in p for b in BLOCKING) for p in h1) - impossible
    return impossible, weak, len(objections) - impossible - weak


def _blocking(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> list[str]:
    return [o.problem for o in check_report(out, manifest, tm)
            if o.target == "H1" and any(b in o.problem for b in BLOCKING)]


def _promote(out: TruthOut, hid: str) -> TruthOut:
    """A copy of the report with hypothesis `hid` as rank 1 (others keep their order), ids renumbered H1.. by rank."""
    cand = out.model_copy(deep=True)
    hs = sorted(cand.diagnosis.hypotheses, key=lambda h: h.rank)
    hs = [h for h in hs if h.id == hid] + [h for h in hs if h.id != hid]
    rename = {h.id: f"H{k}" for k, h in enumerate(hs, start=1)}
    for k, h in enumerate(hs, start=1):
        h.rank, h.id = k, f"H{k}"
    cand.diagnosis.hypotheses = hs
    for a in cand.accounting:
        if a.hypothesis_id in rename:
            a.hypothesis_id = rename[a.hypothesis_id]
    for p in cand.predictions:
        if p.hypothesis_id in rename:
            p.hypothesis_id = rename[p.hypothesis_id]
    return cand


def rerank(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> tuple[TruthOut, str]:
    """When H1 fails an evidence check and a lower hypothesis passes them all, the code puts that one first.

    Lab 2026-12-05 NAV-01: H1 "CPU overload" (no CPU data), the revision "grant revokes" (routine) was rejected, and H3
    "Nav2/gateway software" — the right answer — passed every check. No model call; returns (report, note or '').
    """
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    if len(hs) < 2:
        return out, ""
    failed = _blocking(out, manifest, tm)
    if not failed:
        return _rerank_dominated(out, manifest, tm, hs)
    for h in hs[1:]:
        if len([e for e in h.supports if manifest.item(e) is not None]) < 2:
            continue
        cand = _promote(out, h.id)
        if not _blocking(cand, manifest, tm):
            return cand, (f"code re-ranked: {h.id} \"{h.title[:80]}\" is now H1 because the first H1 "
                          f"\"{hs[0].title[:80]}\" failed: {failed[0][:120]}")
    return out, ""


def _valid(ids: list[str], manifest: EvidenceManifest) -> set[str]:
    return {e for e in ids if manifest.item(e) is not None or e.startswith("series:")}


def _rerank_dominated(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap,
                      hs: list[HypothesisOut]) -> tuple[TruthOut, str]:
    """A lower hypothesis that the model's own citations favour outright goes first.

    Dominance: it cites every item H1 cites as support plus more, and nothing against it that is not also against H1.
    The ranking then contradicts the evidence the model itself laid out. Lab 2026-12-04/05 PR-01 (twice): H1 "drive
    software" vs H2 "drive hardware" citing H1's items plus the fault reports. Never fires on the 22 right answers of
    the 2026-12-06 run nor on 57 earlier reports. No model call.
    """
    s1, r1 = _valid(hs[0].supports, manifest), _valid(hs[0].refutes, manifest)
    for h in hs[1:]:
        sh, rh = _valid(h.supports, manifest), _valid(h.refutes, manifest)
        if len(sh) < 2 or not (sh > s1 and rh <= r1):
            continue
        cand = _promote(out, h.id)
        if not _blocking(cand, manifest, tm):
            return cand, (f"code re-ranked: {h.id} \"{h.title[:80]}\" is now H1: it cites every item the first H1 "
                          f"\"{hs[0].title[:80]}\" cites, plus {len(sh - s1)} more, and no more evidence against it")
    return out, ""


def first_error_time(tm: TruthMap) -> datetime | None:
    errors = [n.first for n in tm.nodes if n.severity in ("ERROR", "CRITICAL")]
    return min(errors) if errors else None


def blocking_failures(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> list[str]:
    """The evidence checks H1 fails that make it unsafe to call it supported (public name for the runner)."""
    return _blocking(out, manifest, tm)

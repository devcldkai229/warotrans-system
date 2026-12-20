"""Closed-loop case service: open → investigate → review → approve/execute ticket → verify → close / reopen."""

from __future__ import annotations

import logging
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.agents.truth.derived import duration_text
from warotrans_ai.application.ask_case_question import ask_case_question
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.application.run_investigation import run_investigation
from warotrans_ai.config.settings import Settings
from warotrans_ai.detection.fingerprint import fingerprint
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.approval import APPROVAL_TTL, Approval
from warotrans_ai.domain.case import AuditEntry, Case, CaseStatus
from warotrans_ai.domain.errors import ApprovalInvalid, DomainError
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity
from warotrans_ai.infrastructure.clients.host_client import HostClient
from warotrans_ai.infrastructure.db.repository import Repository

log = logging.getLogger(__name__)


def _case_notes(run: dict[str, Any]) -> str:
    """The investigation's own reading of the case, for the chat to explain from: findings, hypotheses (with what
    argues for and against them) and the plan. Context, not evidence: the chat still cites evidence for facts."""
    lines: list[str] = []
    for d in run.get("detectors", [])[:6]:
        lines.append(f"Finding {d.get('code')}: {d.get('title', '')}. {d.get('detail', '')}".strip())
    for m in (run.get("measurements") or [])[:10]:
        # Durations only (a clock time in an explanation needs evidence); measured by code, so quotable.
        lines.append(f"Measured: {m.get('what')} {m.get('subject') or ''} {m.get('robot') or ''} lasted "
                     f"{duration_text(float(m.get('seconds') or 0))}{' or more (still open)' if m.get('open') else ''}")
    diag = run.get("diagnosis") or {}
    status = run.get("hypothesis_status") or {}
    for h in (diag.get("hypotheses") or [])[:3]:
        lines.append(f"Hypothesis {h.get('rank', '?')} ({status.get(h.get('id', ''), 'POSSIBLE')}, never confirmed "
                     f"until tested) {h.get('title', '')} [{h.get('subsystem', '')}]: "
                     f"{h.get('mechanism', '')} Unknowns: {'; '.join(h.get('unknowns') or []) or '-'}. "
                     f"Test: {h.get('test_to_confirm', '-')}")
    for p in (run.get("predictions") or [])[:6]:
        lines.append(f"Prediction of {p.get('hypothesis_id')}: {p.get('expectation', '')} -> {p.get('outcome')}")
    chain = run.get("causal_chain") or []
    if chain:
        lines.append("Causal chain: " + " -> ".join(
            f"[{c.get('role')}{', inferred' if c.get('inferred') else ''}] {c.get('what', '')}" for c in chain[:8]))
    for i in (run.get("separate_incidents") or [])[:5]:
        lines.append(f"Independent incident {i.get('number')} (not caused by hypothesis 1), {', '.join(i.get('robots') or [])}: "
                     f"{i.get('title', '')}. Cause: {i.get('cause') or 'not analysed'}. Owner {i.get('owner', '-')}; "
                     f"first action: {i.get('next_action', '-')}")
    depth = run.get("depth") or {}
    if depth:
        lines.append(f"Why: proximate {depth.get('proximate_cause', '-')}; underlying {depth.get('underlying_cause', '-')}; "
                     f"contributing {'; '.join(depth.get('contributing_factors') or []) or '-'}; "
                     f"not prevented because {depth.get('why_not_prevented', '-')}")
    if diag.get("owner"):
        lines.append(f"Owner: {diag['owner']}; severity {diag.get('severity', '-')}")
    res = run.get("resolution") or {}
    if res.get("summary"):
        lines.append(f"Plan: {res['summary']}")
    for step in ((res.get("technician") or {}).get("checklist") or [])[:6]:
        lines.append(f"Check {step.get('order')}: {step.get('instruction', '')} "
                     f"(expect {step.get('expected_observation', '-')})")
    return "\n".join(lines)[:6000]


ISSUE_SEVERITY = {"S1_SAFETY": "CRITICAL", "S2_BUSINESS": "HIGH", "S3_FUNCTIONAL": "MEDIUM", "S4_DEGRADATION": "LOW"}
ISSUE_TYPE = {"A_WORKFLOW": "JOB", "B_NAVIGATION_TRAFFIC": "ROBOT", "C_HARDWARE": "ROBOT",
              "D_CONNECTIVITY_INFRA": "ROBOT", "E_HUMAN_OPERATIONS": "OTHER"}

# The Host refuses an IssueReport description over 2000 characters (Operations IssueModels.cs, MaximumLength(2000)).
ISSUE_DESCRIPTION_MAX = 2000


def fit_description(core: list[str], extra: list[str], limit: int = ISSUE_DESCRIPTION_MAX) -> str:
    """The ticket text within the Host's limit: the diagnosis (core) first and whole when it fits; the chat notes and
    explanation (extra) only as far as room is left, the last one shortened with an ellipsis; never over the limit."""
    text = "\n".join(x for x in core if x)
    if len(text) > limit:
        return text[: limit - 1].rstrip() + "…"
    for line in (x for x in extra if x):
        room = limit - len(text) - 1                       # the newline before the line
        if len(line) <= room:
            text += "\n" + line
            continue
        if room > 40:                                      # a stub of a few words helps nobody
            text += "\n" + line[: room - 1].rstrip() + "…"
        break
    return text


class CaseService:
    def __init__(self, repo: Repository, gateway: ModelGateway, settings: Settings, host: HostClient | None,
                 knowledge: Any = None, fleet_factory: Any = None) -> None:
        self.repo, self.gateway, self.settings, self.host = repo, gateway, settings, host
        self.knowledge = knowledge                  # knowledge.service.KnowledgeBase (truth agent)
        self.fleet_factory = fleet_factory          # journal_id -> FleetContext | None (truth agent)

    # ---------------------------------------------------------------- detect / open
    def open_from_manifest(self, manifest: EvidenceManifest, actor: str, title: str | None = None,
                           journal_id: str | None = None, fingerprint_override: str | None = None) -> Case:
        occ = run_detectors(manifest)
        top = occ[0] if occ else None
        fp = fingerprint(top) if top else (fingerprint_override or f"manual-{manifest.sha256()[:20]}")
        existing = self.repo.find_open_case(fp)
        if existing is not None:
            existing.occurrences += 1
            existing.updated_at = datetime.now(UTC)
            if journal_id is not None and journal_id == existing.journal_id:
                # The same journal grew (the fault went on): investigate the newest evidence, not the first glimpse.
                existing.window_to = max(existing.window_to, manifest.window_to)
                existing.robots = sorted(set(existing.robots) | {r for o in occ for r in o.robots if r})
                existing.detector_codes = list(dict.fromkeys(existing.detector_codes + [o.code for o in occ]))
                manifest.case_id = existing.id
                self.repo.save_manifest(existing.id, manifest)
            self.repo.save_case(existing)
            return existing
        now = datetime.now(UTC)
        case = Case(id=f"case-{uuid.uuid4().hex[:10]}", fingerprint=fp,
                    title=title or (top.title if top else "Manual investigation"),
                    group=top.group if top else FaultGroup.B_NAVIGATION_TRAFFIC,
                    severity=top.severity if top else Severity.S4_DEGRADATION,
                    robots=sorted({r for o in occ for r in o.robots}) or manifest.robots,
                    subjects=sorted({x for o in occ for x in o.subjects}), detector_codes=[o.code for o in occ],
                    journal_id=journal_id, window_from=manifest.window_from, window_to=manifest.window_to,
                    created_at=now, updated_at=now)
        case.audit.append(AuditEntry(at=now, actor=actor, action="DETECTED", detail=", ".join(case.detector_codes) or "manual"))
        self.repo.save_case(case)
        manifest.case_id = case.id
        self.repo.save_manifest(case.id, manifest)
        return case

    # ---------------------------------------------------------------- investigate
    def investigate(self, case_id: str, actor: str, background: bool = True) -> Case:
        case = self.repo.get_case(case_id)
        case.transition(CaseStatus.INVESTIGATING, actor)
        self.repo.save_case(case)
        if background:
            threading.Thread(target=self._run, args=(case_id,), daemon=True).start()
        else:
            self._run(case_id)
        return self.repo.get_case(case_id)

    def _run(self, case_id: str) -> None:
        manifest = self._with_notes(case_id, self.repo.latest_manifest(case_id))
        try:
            result = self.investigate_manifest(manifest, self.repo.get_case(case_id).journal_id)
            status = {"DIAGNOSED": CaseStatus.DIAGNOSED, "NO_ANOMALY": CaseStatus.DIAGNOSED,
                      "NEEDS_MORE_EVIDENCE": CaseStatus.NEEDS_MORE_EVIDENCE}.get(result.status, CaseStatus.ANALYSIS_INCOMPLETE)
            self.repo.save_run(case_id, result.run_id, result.status, result.cost_usd, result.model_dump(mode="json"))
            detail = f"{result.status}, {result.cost_usd:.4f} USD"
        except Exception as exc:  # noqa: BLE001 - a failed run is recorded, never lost
            status, detail = CaseStatus.ANALYSIS_INCOMPLETE, f"{type(exc).__name__}: {str(exc)[:200]}"
        case = self.repo.get_case(case_id)
        if case.status == CaseStatus.INVESTIGATING:
            case.transition(status, "ai-worker", detail)
            if result_sev := self._severity_from_run(case_id):
                case.severity = result_sev
            if status == CaseStatus.DIAGNOSED:
                self._name_after_cause(case)
            self.repo.save_case(case)

    def investigate_manifest(self, manifest: EvidenceManifest, journal_id: str | None) -> Any:
        """One run of the truth agent with the configured limits."""
        s = self.settings
        if self.knowledge is None:
            from warotrans_ai.knowledge.service import KnowledgeBase  # noqa: PLC0415

            self.knowledge = KnowledgeBase.from_settings(s)
        fleet = None
        if self.fleet_factory is not None:
            try:
                fleet = self.fleet_factory(journal_id)
            except Exception:  # noqa: BLE001 - other trips are optional evidence
                fleet = None
        return run_investigation(manifest, self.gateway, knowledge=self.knowledge, fleet=fleet,
                                 max_usd=s.max_usd_per_run, max_tokens=s.max_tokens,
                                 language=s.output_language, utc_offset=s.display_utc_offset_hours,
                                 max_turns=s.max_agent_turns, max_tool_calls=s.max_tool_calls,
                                 max_seconds=s.max_run_seconds, critic_model=s.model_judge or None,
                                 max_recheck_turns=s.max_recheck_turns)

    def _name_after_cause(self, case: Case) -> None:
        """Title and group from the main hypothesis. Prod 2026-12-20: a case about two robots deadlocked by the traffic
        coordinator stayed "The robot reported a drive or safety fault / hardware", the last and least of its three
        incidents, and its ticket was filed under hardware. What the rules found stays in detector_codes and audit."""
        top = next(iter(sorted(((self.repo.latest_run(case.id) or {}).get("diagnosis") or {}).get("hypotheses") or [],
                               key=lambda h: h.get("rank", 99))), None)
        if not top or not str(top.get("title") or "").strip():
            return
        title = str(top["title"]).strip()[:200]
        if title != case.title:
            case.audit.append(AuditEntry(at=datetime.now(UTC), actor="ai-worker", action="RENAMED",
                                         detail=f"{case.title} → {title}"[:300]))
            case.title = title
        if top.get("group"):
            case.group = FaultGroup(top["group"])

    def _severity_from_run(self, case_id: str) -> Severity | None:
        run = self.repo.latest_run(case_id)
        sev = ((run or {}).get("diagnosis") or {}).get("severity")
        return Severity(sev) if sev else None

    # ---------------------------------------------------------------- chat
    def ask(self, case_id: str, question: str, actor: str) -> dict[str, Any]:
        manifest = self.repo.latest_manifest(case_id)
        run = self.repo.latest_run(case_id) or {}
        diag = run.get("diagnosis") or {}
        key = [e for d in run.get("detectors", []) for e in d.get("evidence_ids", [])]
        key = list((run.get("investigation") or {}).get("onset_evidence_ids", [])) + key
        if diag.get("hypotheses"):
            key += diag["hypotheses"][0].get("supports", [])
        history: list[tuple[str, str]] = []
        for m in self.repo.chat(case_id):
            if m.get("role") == "user":
                history.append((m.get("text", ""), ""))
            elif history and m.get("role") == "assistant":
                history[-1] = (history[-1][0], m.get("answer", ""))
        notes = self._technician_notes(case_id)
        notes.append({"id": f"note:{len(notes) + 1}", "actor": actor, "text": question[:600]})
        self.repo.add_chat(case_id, "user", {"text": question, "actor": actor})
        cards = self._chat_knowledge(question, run, history)       # also opens the knowledge base for the tools
        fleet = None
        if self.fleet_factory is not None:
            try:
                fleet = self.fleet_factory(self.repo.get_case(case_id).journal_id)
            except Exception:  # noqa: BLE001 - other trips are optional evidence
                fleet = None
        answer = ask_case_question(manifest, question, self.gateway,
                                   notes=[(n["id"], f"{n['actor']}: {n['text']}") for n in notes[-12:]],
                                   diagnosis_summary=diag.get("reasoning_summary", ""),
                                   key_evidence_ids=key, language=self.settings.output_language,
                                   offset_hours=self.settings.display_utc_offset_hours,
                                   history=[h for h in history if h[1]][-6:],
                                   case_notes=_case_notes(run), knowledge=cards,
                                   knowledge_base=self.knowledge, fleet=fleet,
                                   max_turns=self.settings.chat_max_turns,
                                   effort=self.settings.chat_reasoning_effort.strip() or None)
        body = answer.model_dump(mode="json")
        self.repo.add_chat(case_id, "assistant", body)
        return body

    def _technician_notes(self, case_id: str) -> list[dict[str, Any]]:
        """What people told the AI in this case's chat (questions, observations on site, what they checked), as
        reported observations `note:N`: the chat may cite them and a new investigation reads them. A message asking
        for a ticket, or one refused as outside the chat's scope, is not a note."""
        msgs = self.repo.chat(case_id)
        notes: list[dict[str, Any]] = []
        for k, m in enumerate(msgs):
            text = str(m.get("text") or "").strip()
            if m.get("role") != "user" or not text:
                continue
            reply = msgs[k + 1] if k + 1 < len(msgs) and msgs[k + 1].get("role") == "assistant" else {}
            if reply.get("intent") in ("DRAFT_TICKET", "OFF_TOPIC"):   # a ticket request or a refused question
                continue
            notes.append({"id": f"note:{len(notes) + 1}", "actor": m.get("actor") or "technician",
                          "at": m.get("at"), "text": text[:600]})
        return notes

    def _with_notes(self, case_id: str, manifest: EvidenceManifest) -> EvidenceManifest:
        """The manifest plus the technician's notes as HUMAN_ACTION evidence (free text: untrusted data), so a new
        investigation weighs what people saw on site and searches for what they asked about. Not persisted."""
        notes = self._technician_notes(case_id)[-12:]
        if not notes:
            return manifest
        extra = [EvidenceItem(id=n["id"], kind=EvidenceKind.HUMAN_ACTION, at=manifest.window_to,
                              source="technician-chat", subject="case chat",
                              summary=f"{n['actor']} told the AI in the case chat (after the incident)",
                              attributes={"reported_at": n.get("at") or ""}, untrusted_text=n["text"])
                 for n in notes]
        return manifest.model_copy(update={"items": [*manifest.items, *extra]})

    def _chat_knowledge(self, question: str, run: dict[str, Any],
                        history: list[tuple[str, str]]) -> list[tuple[str, str]]:
        """Knowledge cards that explain the codes of this case and the question (what LINK_DOWN or a quarantine
        means), so the chat can explain instead of only quoting. Never stops the chat: no cards on any failure."""
        try:
            if self.knowledge is None:
                from warotrans_ai.knowledge.service import KnowledgeBase  # noqa: PLC0415

                self.knowledge = KnowledgeBase.from_settings(self.settings)
            codes = " ".join(d.get("code", "") for d in run.get("detectors", []))
            earlier = history[-1][0] if history else ""
            hits = self.knowledge.search(f"{question} {earlier} {codes}".strip(), k=4)
            return [(h.card.id, h.render(1400)) for h in hits]
        except Exception as exc:  # noqa: BLE001 - knowledge is optional for the chat
            log.warning("chat knowledge unavailable (%s)", type(exc).__name__)
            return []

    # ---------------------------------------------------------------- actions
    def propose_issue_report(self, case_id: str, bearer: str | None = None) -> dict[str, Any]:
        case = self.repo.get_case(case_id)
        run = self.repo.latest_run(case_id) or {}
        res = run.get("resolution") or {}
        diag = run.get("diagnosis") or {}
        top = (diag.get("hypotheses") or [{}])[0]
        lines = [f"[AI case {case.id}] {case.title}", f"Owner: {res.get('owner', diag.get('owner', '-'))}",
                 f"Most likely: {top.get('title', '-')} ({top.get('subsystem', '-')})", res.get("summary", "")]
        if res.get("technician"):
            lines += ["Checklist:"] + [f"{s['order']}. {s['instruction']}" for s in res["technician"]["checklist"]]
        if res.get("engineering"):
            eng = res["engineering"]
            lines += [f"Engineering: {eng['title']} — module {eng['suspected_module']}",
                      "Reproduction: " + " / ".join(eng["reproduction"])]
        if res.get("verification"):
            lines += ["Verify: " + res["verification"]["method"]]
        for i in (run.get("separate_incidents") or [])[:4]:       # other faults of the same minutes, with their own owner
            lines.append(f"Separate incident ({', '.join(i.get('robots') or []) or '-'}, {i.get('owner', '-')}): "
                         f"{i.get('title', '')} — {i.get('next_action', '')}")
        # What the person worked out with the AI before asking for the ticket: their notes and the last full answer.
        # They come after the diagnosis and are the first to be shortened, so the draft fits the Host's limit.
        extra: list[str] = []
        notes = self._technician_notes(case_id)
        if notes:
            extra += ["Technician notes (case chat):"] + [f"- {n['actor']}: {n['text']}" for n in notes[-6:]]
        explained = next((m.get("answer", "") for m in reversed(self.repo.chat(case_id))
                          if m.get("role") == "assistant" and m.get("intent", "ANSWER") == "ANSWER"
                          and not m.get("insufficient") and m.get("answer")), "")
        if explained:
            extra += ["AI explanation (case chat): " + explained[:900]]
        issue_type = ISSUE_TYPE.get(case.group.value, "OTHER")
        # Every robot of the case, the one the strongest finding names first: a request served by two robots must
        # say whose fault it is, not just the first robot that happened to be known.
        primary = self._primary_robots(case)
        named = [f"{r} (fault)" if k == 0 else r for k, r in enumerate(primary)]
        lines.insert(1, "Robots: " + (", ".join(named) or "-"))
        if (res.get("owner") or diag.get("owner")) == "DEVELOPER":
            lines.insert(2, "Code fault: yes (a developer owns the fix)")
        robot_id = None
        if issue_type == "ROBOT":
            ids = self.host.robot_ids(bearer) if (self.host and bearer) else {}
            robot_id = next((ids[r] for r in primary if r in ids), None)
            if robot_id is None:            # a ROBOT issue must name a robot the system knows
                issue_type = "OTHER"
        payload = {"issueType": issue_type, "severity": ISSUE_SEVERITY.get(case.severity.value, "MEDIUM"),
                   "description": fit_description(lines, extra), "robotId": robot_id, "problemCode": None}
        return {"action": "CREATE_ISSUE_REPORT", "payload": payload, "caseVersion": case.version}

    def _primary_robots(self, case: Case) -> list[str]:
        """Robots of the case, those named by the first detector finding first."""
        try:
            occ = run_detectors(self.repo.latest_manifest(case.id))
        except Exception:  # noqa: BLE001 - no manifest: keep the case's own order
            occ = []
        ordered = [r for o in occ for r in o.robots if r]
        return list(dict.fromkeys(ordered + list(case.robots)))

    def is_code_fault(self, case_id: str) -> bool:
        run = self.repo.latest_run(case_id) or {}
        res, diag = run.get("resolution") or {}, run.get("diagnosis") or {}
        return (res.get("owner") or diag.get("owner")) == "DEVELOPER" or bool(res.get("engineering"))

    def propose_jira(self, case_id: str, web_base_url: str | None = None) -> dict[str, Any]:
        """Only code faults go to Jira, and only from the case's IssueReport (one ticket per case)."""
        case = self.repo.get_case(case_id)
        if not case.issue_report_id:
            raise DomainError("create the IssueReport first")
        if case.jira_key:
            raise DomainError(f"already in Jira as {case.jira_key}")
        if not self.is_code_fault(case_id):
            raise DomainError("not a code fault (owner is not DEVELOPER): it stays an IssueReport")
        run = self.repo.latest_run(case_id) or {}
        top = ((run.get("diagnosis") or {}).get("hypotheses") or [{}])[0]
        links: dict[str, str] = {}
        if web_base_url:
            links["AI case"] = f"{web_base_url.rstrip('/')}/tech/incidents/{case.id}"
            if case.journal_id:
                links["Replay"] = f"{web_base_url.rstrip('/')}/tech/journals/{case.journal_id}"
        robots = self._primary_robots(case)
        summary = f"[{'/'.join(robots) or 'WaroTrans'}] {top.get('title') or case.title}"[:240]
        labels = ["ai-case"] + [c.lower().replace("_", "-") for c in case.detector_codes][:5]
        payload = {"issueId": case.issue_report_id, "summary": summary, "labels": labels, "links": links}
        return {"action": "EXPORT_TO_JIRA", "payload": payload, "caseVersion": case.version}

    def approve(self, case_id: str, action: str, payload: dict[str, Any], approver: str, case_version: int) -> Approval:
        case = self.repo.get_case(case_id)
        if case.version != case_version:
            raise ApprovalInvalid("case changed; review it again")
        approval = Approval(id=f"apr-{uuid.uuid4().hex[:12]}", case_id=case_id, action=action, payload=payload,
                            payload_sha256=Approval.hash_payload(payload), approver=approver,
                            expected_case_version=case.version, expires_at=datetime.now(UTC) + APPROVAL_TTL)
        self.repo.save_approval(approval)
        return approval

    def execute(self, case_id: str, approval_id: str, payload: dict[str, Any], bearer: str, actor: str) -> Case:
        case = self.repo.get_case(case_id)
        approval = self.repo.get_approval(approval_id)
        if approval.approver != actor:
            raise ApprovalInvalid("only the approver can execute this approval")
        if approval.action == "CREATE_ISSUE_REPORT" and case.issue_report_id:   # one IssueReport per case
            return case
        if approval.action == "EXPORT_TO_JIRA" and case.jira_key:                # one Jira ticket per case
            return case
        approval.check_usable(payload, case.version)
        if approval.action == "EXPORT_TO_JIRA":
            if self.host is None:
                raise DomainError("WaroTrans Host is not configured")
            body = {k: payload.get(k) for k in ("summary", "labels", "links")}
            ticket = self.host.export_issue_to_jira(bearer, str(payload["issueId"]), body)
            case.jira_key, case.jira_url = ticket.get("key"), ticket.get("url")
            case.audit.append(AuditEntry(at=datetime.now(UTC), actor=actor, action="JIRA",
                                         detail=f"{case.jira_key} {case.jira_url}"))
            case.version += 1
            case.updated_at = datetime.now(UTC)
        elif approval.action == "CREATE_ISSUE_REPORT":
            if self.host is None:
                raise DomainError("WaroTrans Host is not configured")
            issue = self.host.create_issue_report(bearer, payload)
            case.issue_report_id = str(issue.get("id"))
            case.transition(CaseStatus.TICKETED, actor, f"IssueReport {issue.get('code', case.issue_report_id)}")
        approval.used_at = datetime.now(UTC)
        self.repo.save_approval(approval)
        self.repo.save_case(case)
        return case

    def start_resolution(self, case_id: str, actor: str) -> Case:
        case = self.repo.get_case(case_id)
        case.transition(CaseStatus.IN_RESOLUTION, actor)
        self.repo.save_case(case)
        return case

    def verify(self, case_id: str, actor: str, method: str, passed: bool, notes: str, evidence: list[str]) -> Case:
        case = self.repo.get_case(case_id)
        if case.status != CaseStatus.VERIFYING:
            case.transition(CaseStatus.VERIFYING, actor, method)
        case.transition(CaseStatus.CLOSED if passed else CaseStatus.IN_RESOLUTION, actor,
                        f"{'PASS' if passed else 'FAIL'}: {method}. {notes} evidence={','.join(evidence)}")
        self.repo.save_case(case)
        return case

    def recover_interrupted(self, older_than: timedelta) -> list[Case]:
        """A process that died mid-run leaves its case INVESTIGATING for ever (nothing may leave that state but the run
        itself; lab 2026-11-25). A run takes well under a minute: one this old was interrupted, so it is marked
        ANALYSIS_INCOMPLETE, from where it may be investigated (or dismissed) again."""
        out = []
        cutoff = datetime.now(UTC) - older_than
        for case in self.repo.list_cases(status=CaseStatus.INVESTIGATING.value, limit=500):
            # Since the run started (the audit), not updated_at: a re-count of a growing journal touches that.
            started = max((x.at for x in case.audit if x.action.endswith("INVESTIGATING")), default=case.updated_at)
            if started < cutoff:
                case.transition(CaseStatus.ANALYSIS_INCOMPLETE, "ai-worker", "investigation interrupted (process ended)")
                self.repo.save_case(case)
                out.append(case)
        return out

    def dismiss(self, case_id: str, actor: str, reason: str) -> Case:
        case = self.repo.get_case(case_id)
        case.transition(CaseStatus.DISMISSED, actor, reason)
        self.repo.save_case(case)
        return case

    def reopen(self, case_id: str, actor: str, reason: str) -> Case:
        case = self.repo.get_case(case_id)
        case.transition(CaseStatus.REOPENED, actor, reason)
        self.repo.save_case(case)
        return case


def available_actions(case: Case, role: str) -> list[str]:
    """What the caller may do next: Administrators and Technicians work incident cases; Staff only read them."""
    can_investigate = can_approve = can_close = role in ("ADMIN", "TECHNICIAN")
    acts: list[str] = []
    s = case.status
    if can_investigate and s in (CaseStatus.DETECTED, CaseStatus.REOPENED, CaseStatus.NEEDS_MORE_EVIDENCE,
                                 CaseStatus.ANALYSIS_INCOMPLETE, CaseStatus.DIAGNOSED):
        acts.append("INVESTIGATE")
    if can_investigate and s not in (CaseStatus.DETECTED,):
        acts.append("ASK")
    if can_approve and s == CaseStatus.DIAGNOSED and not case.issue_report_id:
        acts.append("CREATE_TICKET")
    if can_approve and case.issue_report_id and not case.jira_key and s in (
            CaseStatus.TICKETED, CaseStatus.IN_RESOLUTION, CaseStatus.VERIFYING):
        acts.append("PUSH_JIRA")
    if can_close and s == CaseStatus.TICKETED:
        acts.append("START_RESOLUTION")
    if can_close and s in (CaseStatus.TICKETED, CaseStatus.IN_RESOLUTION, CaseStatus.VERIFYING):
        acts.append("VERIFY")
    if can_close and s not in (CaseStatus.CLOSED, CaseStatus.DISMISSED, CaseStatus.INVESTIGATING):
        acts.append("DISMISS")
    if can_close and s in (CaseStatus.CLOSED, CaseStatus.DISMISSED):
        acts.append("REOPEN")
    return acts

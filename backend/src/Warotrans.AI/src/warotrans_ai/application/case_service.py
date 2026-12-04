"""Closed-loop case service: open → investigate → review → approve/execute ticket → verify → close / reopen."""

from __future__ import annotations

import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.application.ask_case_question import ask_case_question
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.application.run_investigation import run_investigation
from warotrans_ai.config.settings import Settings
from warotrans_ai.detection.fingerprint import fingerprint
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.approval import APPROVAL_TTL, Approval
from warotrans_ai.domain.case import AuditEntry, Case, CaseStatus
from warotrans_ai.domain.errors import ApprovalInvalid, DomainError
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity
from warotrans_ai.infrastructure.clients.host_client import HostClient
from warotrans_ai.infrastructure.db.repository import Repository

ISSUE_SEVERITY = {"S1_SAFETY": "CRITICAL", "S2_BUSINESS": "HIGH", "S3_FUNCTIONAL": "MEDIUM", "S4_DEGRADATION": "LOW"}
ISSUE_TYPE = {"A_WORKFLOW": "JOB", "B_NAVIGATION_TRAFFIC": "ROBOT", "C_HARDWARE": "ROBOT",
              "D_CONNECTIVITY_INFRA": "ROBOT", "E_HUMAN_OPERATIONS": "OTHER"}


class CaseService:
    def __init__(self, repo: Repository, gateway: ModelGateway, settings: Settings, host: HostClient | None) -> None:
        self.repo, self.gateway, self.settings, self.host = repo, gateway, settings, host

    # ---------------------------------------------------------------- detect / open
    def open_from_manifest(self, manifest: EvidenceManifest, actor: str, title: str | None = None,
                           journal_id: str | None = None) -> Case:
        occ = run_detectors(manifest)
        top = occ[0] if occ else None
        fp = fingerprint(top) if top else f"manual-{manifest.sha256()[:20]}"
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
        manifest = self.repo.latest_manifest(case_id)
        try:
            result = run_investigation(manifest, self.gateway, max_usd=self.settings.max_usd_per_run,
                                       max_tokens=self.settings.max_tokens)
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
            self.repo.save_case(case)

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
        self.repo.add_chat(case_id, "user", {"text": question, "actor": actor})
        answer = ask_case_question(manifest, question, self.gateway, diagnosis_summary=diag.get("reasoning_summary", ""),
                                   key_evidence_ids=key)
        body = answer.model_dump(mode="json")
        self.repo.add_chat(case_id, "assistant", body)
        return body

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
                   "description": "\n".join(x for x in lines if x)[:3800], "robotId": robot_id, "problemCode": None}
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

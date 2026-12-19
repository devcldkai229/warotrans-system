"""What the code can read off the journal by joining items, written onto the items themselves (no model call).

Lab 2026-12-19 (R191226001): the report sent RBT-001 to the wrong shelf, and called a goal the robot's own gateway had
cancelled to get a new path a Nav2 failure. Both answers were in the evidence, just not on the item the model read:
- a MOVE step is saved without its destination until the Host picks the shelf: the destination of the later save is
  written on every earlier one, and on the commands of the step;
- "Nav2 goal CANCELED" does not say who cancelled it: the gateway's own line does (an event of its own, or a line of
  the black box), and what Nav2 logs as ERROR while a goal is being cancelled is an echo of it, not a failure.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta

from warotrans_ai.domain.evidence import EvidenceItem

CANCEL_BEFORE = timedelta(seconds=5)     # a cancel request this long before the goal ended is the reason it ended
ECHO_WITHIN = timedelta(seconds=2)
# What the nodes print while a goal is cancelled from outside (they log it at ERROR/WARN level).
ECHO_OF_CANCEL = re.compile(r"Failed to get result for \w+ in node halt|\[ActionServer\] Aborting handle|"
                            r"Failed to cancel action server|Client requested to cancel", re.I)
_STAMP = re.compile(r"^(\d\d):(\d\d):(\d\d)\.(\d{3}) \S+ \[(\S+)\] (.*)$")
_CANCEL = re.compile(r"\[Nav2CancelRequested\] commandId=(\S+) reason=([A-Z_]+)")
_HOLD = re.compile(r"\[HoldReplan\] commandId=(\S+) (held [^\n]{0,120})")
CANCEL_MEANING = {
    "REPLAN": "designed: the robot asks for a new path and goes on with the same command",
    "BACKEND": "the Host cancelled the command", "TIMEOUT": "the command ran out of time",
    "GRANT_LOSS": "the traffic grant was lost", "CORRIDOR": "the path left the reserved corridor",
    "OBSTACLE": "an obstacle held the robot too long", "DRIVE_FAULT": "a drive fault was detected",
}


def _event(i: EvidenceItem) -> str:
    return str(i.attributes.get("event") or "")


def step_label(i: EvidenceItem) -> str:
    a = i.attributes
    return f"Step {a.get('position') or '?'}/{a.get('count') or '?'}"


def fill_step_targets(items: list[EvidenceItem]) -> None:
    """Every save of a step names its destination (the next one known), and every command names its step."""
    steps: dict[str, list[EvidenceItem]] = {}
    for i in sorted(items, key=lambda x: x.at):
        if i.attributes.get("entity") == "STEP" and i.attributes.get("id"):
            steps.setdefault(str(i.attributes["id"]), []).append(i)
    for saves in steps.values():
        target = None
        for i in reversed(saves):
            own = i.attributes.get("target")
            if own:
                target = own
            elif target:
                i.attributes["target"] = target
                i.attributes["target_saved_later"] = True
                i.summary += f" → {target}"
    for i in items:
        own_step = steps.get(str(i.attributes.get("step_id") or "")) if _event(i) == "command" else None
        if own_step:
            target = next((s.attributes["target"] for s in own_step if s.attributes.get("target")), None)
            i.attributes.update(step=step_label(own_step[0]), **({"target": target} if target else {}))
            i.summary += f" for {step_label(own_step[0])}" + (f" → {target}" if target else "")


def _cancel_requests(items: list[EvidenceItem]) -> list[tuple[datetime, str | None, str, str, str]]:
    """(when, robot, command, reason, detail) the gateway gave for each cancel."""
    out = []
    for i in items:
        if _event(i) == "nav2.cancel.requested":
            a = i.attributes
            out.append((i.at, i.robot, str(a.get("command_id") or ""), str(a.get("reason") or ""),
                        str(a.get("detail") or "")))
        elif _event(i) == "robot.blackbox" and i.untrusted_text:
            held: dict[str, str] = {}
            for line in i.untrusted_text.split("\n"):
                m = _STAMP.match(line)
                if m is None:
                    continue
                at = i.at.replace(hour=int(m[1]), minute=int(m[2]), second=int(m[3]), microsecond=int(m[4]) * 1000)
                if at > i.at + timedelta(hours=1):           # the box spans midnight
                    at -= timedelta(days=1)
                h = _HOLD.search(m[6])
                if h is not None:
                    held[h[1]] = h[2]
                c = _CANCEL.search(m[6])
                if c is not None:
                    out.append((at, i.robot, c[1], c[2], held.pop(c[1], "") if c[2] == "REPLAN" else ""))
    return out


def explain_cancels(items: list[EvidenceItem]) -> None:
    """Who cancelled each goal and why, and which Nav2 error lines are only the echo of that cancel."""
    requests = _cancel_requests(items)
    cancels = [i for i in items if _event(i) == "nav2.goal.canceled"]
    for i in cancels:
        near = [r for r in requests if r[1] == i.robot and timedelta() <= i.at - r[0] <= CANCEL_BEFORE
                and r[2] in ("", str(i.attributes.get("command_id") or r[2]))]
        if not near:
            i.attributes["cancel_reason"] = "not recorded"
            i.summary += " (a client asked for it — Nav2 did not fail on its own; the reason was not recorded)"
            continue
        _at, _robot, _cmd, reason, detail = max(near, key=lambda r: r[0])
        meaning = CANCEL_MEANING.get(reason, "")
        i.attributes.update(cancelled_by="robot gateway", cancel_reason=reason)
        if detail:
            i.attributes["detail"] = detail
        i.summary += (f" by the robot's own gateway, reason {reason}" + (f" ({detail})" if detail else "")
                      + (f": {meaning}" if meaning else ""))
    for i in items:
        if _event(i) != "robot.log" or not i.untrusted_text or not ECHO_OF_CANCEL.search(i.untrusted_text):
            continue
        goal = next((c for c in cancels if c.robot == i.robot and abs(c.at - i.at) <= ECHO_WITHIN), None)
        if goal is not None:
            i.attributes.update(echo_of=goal.id, logged_as=i.attributes.get("severity"), severity="INFO")
            i.summary += " — printed because the goal was being cancelled from outside, not a failure of its own"


def enrich(items: list[EvidenceItem]) -> list[EvidenceItem]:
    fill_step_targets(items)
    explain_cancels(items)
    return items

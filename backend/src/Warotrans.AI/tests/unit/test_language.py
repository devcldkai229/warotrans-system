"""Text for people in their language and on their clock: agents write Vietnamese when configured, the chat answers in
the question's language and remembers the previous exchange, and code (not the model) moves quoted evidence times from
UTC to the readers' local clock."""

from datetime import UTC, datetime

from warotrans_ai.agents.context import system_rules
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.application.ask_case_question import ChatOut, Sentence, ask_case_question
from warotrans_ai.application.local_clock import LocalClock
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest

FROM = datetime(2026, 12, 5, 5, 2, 5, tzinfo=UTC)
TO = datetime(2026, 12, 5, 5, 3, 10, tzinfo=UTC)


class RecordingGateway:
    """Fake model: records the prompt it was given and answers one cited sentence quoting a UTC evidence time."""

    def __init__(self, cite: str) -> None:
        self.cite = cite
        self.system = ""
        self.user = ""

    def structured(self, *, system: str, user: str, schema: object, purpose: str, budget: object,
                   **_: object) -> ChatOut:
        self.system, self.user = system, user
        return ChatOut(sentences=[Sentence(text="RBT-002 dừng lúc 05:02:29.", evidence_ids=[self.cite], kind="FACT",
                                           new_paragraph=False)],
                       insufficient=False, intent="ANSWER")


def _manifest() -> EvidenceManifest:
    item = EvidenceItem(id="rec:1", kind=EvidenceKind.COMMAND, at=datetime(2026, 12, 5, 5, 2, 29, tzinfo=UTC),
                        source="host", robot="RBT-002", summary="NAVIGATE_TO_POSE RBT-002 SUCCEEDED")
    return EvidenceManifest(id="m", window_from=FROM, window_to=TO, robots=["RBT-002"], items=[item])


def test_evidence_times_in_text_move_to_the_local_clock() -> None:
    local = LocalClock(FROM, TO, 7)
    assert local.text("bị từ chối từ 05:02:29 đến 05:02:49") == "bị từ chối từ 12:02:29 đến 12:02:49"
    assert local.text("lúc 05:03") == "lúc 12:03"


def test_times_that_are_not_evidence_utc_times_stay() -> None:
    local = LocalClock(FROM, TO, 7)
    assert local.text("đã là giờ địa phương 12:02:29") == "đã là giờ địa phương 12:02:29"    # outside the window
    assert local.text("2026-12-05T05:02:29Z") == "2026-12-05T05:02:29Z"                       # machine timestamp
    assert local.text("2026-12-05 05:02:29") == "2026-12-05 05:02:29"
    assert local.text("chờ 1:05:02") == "chờ 1:05:02"                                         # a duration
    assert LocalClock(FROM, TO, 0).text("05:02:29") == "05:02:29"                             # no offset configured


def test_a_window_across_midnight_still_converts() -> None:
    local = LocalClock(datetime(2026, 12, 5, 23, 59, tzinfo=UTC), datetime(2026, 12, 6, 0, 1, tzinfo=UTC), 7)
    assert local.text("23:59:30 rồi 00:00:40") == "06:59:30 rồi 07:00:40"


def test_models_keep_machine_fields_and_move_text() -> None:
    inv = InvestigatorOut.model_validate({
        "is_anomalous": True, "anomaly": "Từ 05:02:29 kế hoạch bị từ chối", "onset_at": "2026-12-05T05:02:29Z",
        "onset_evidence_ids": ["rec:1"], "onset_description": "lúc 05:02:29", "facts": [], "missing_evidence": [],
        "ordering_notes": ""})
    out = LocalClock(FROM, TO, 7).model(inv)
    assert out.anomaly == "Từ 12:02:29 kế hoạch bị từ chối"
    assert out.onset_description == "lúc 12:02:29"
    assert out.onset_at == "2026-12-05T05:02:29Z"


def test_rules_add_the_language_only_when_it_is_not_english() -> None:
    assert "Vietnamese" not in system_rules()
    assert "Vietnamese" not in system_rules("en")
    assert "Vietnamese" in system_rules("vi") and "never translate" in system_rules("vi")


def test_chat_follows_the_question_language_remembers_the_last_question_and_quotes_local_time() -> None:
    gw = RecordingGateway("rec:1")
    answer = ask_case_question(_manifest(), "nói bằng tiếng việt đi", gw, language="vi", offset_hours=7,
                               history=[("Why did the robot stop?", "It finished its goal.")])
    assert answer.dropped == 0 and answer.sentences[0].evidence_ids == ["rec:1"]
    assert answer.sentences[0].text == "RBT-002 dừng lúc 12:02:29."
    assert "Q: Why did the robot stop?" in gw.user          # the follow-up has something to refer to
    assert "LAST EARLIER QUESTION" in gw.system
    assert "write in Vietnamese" in gw.system               # the default when the question's language is unclear


def test_chat_without_history_has_no_earlier_block() -> None:
    gw = RecordingGateway("rec:1")
    answer = ask_case_question(_manifest(), "What happened?", gw)
    assert "EARLIER IN THIS CHAT" not in gw.user
    assert "write in English" in gw.system
    assert answer.sentences[0].text == "RBT-002 dừng lúc 05:02:29."    # no offset configured: UTC as written

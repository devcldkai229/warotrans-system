"""The case chat explains, not only quotes: explanations and next steps stand without evidence, facts never do, and a
clock time is always a fact. A request for a ticket comes back as an intent, not as "no evidence of a ticket"."""

from __future__ import annotations

from datetime import UTC, datetime

from warotrans_ai.application.ask_case_question import ChatOut, Sentence, ask_case_question
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest

FROM = datetime(2026, 12, 5, 4, 33, 0, tzinfo=UTC)
TO = datetime(2026, 12, 5, 4, 48, 0, tzinfo=UTC)


def _manifest() -> EvidenceManifest:
    item = EvidenceItem(id="rec:1", kind=EvidenceKind.ROBOT_STATE, at=datetime(2026, 12, 5, 4, 33, 57, tzinfo=UTC),
                        source="host", robot="RBT-002", summary="RBT-002 gate LINK_DOWN")
    return EvidenceManifest(id="m", window_from=FROM, window_to=TO, robots=["RBT-002"], items=[item])


def _s(text: str, kind: str, ids: list[str] | None = None, para: bool = False) -> Sentence:
    return Sentence(text=text, evidence_ids=ids or [], kind=kind, new_paragraph=para)  # type: ignore[arg-type]


class Fixed:
    def __init__(self, out: ChatOut) -> None:
        self.out = out
        self.system = ""
        self.user = ""

    def structured(self, *, system: str, user: str, **_: object) -> ChatOut:
        self.system, self.user = system, user
        return self.out


def test_explanations_and_next_steps_stand_without_evidence_but_facts_and_times_do_not() -> None:
    gw = Fixed(ChatOut(sentences=[
        _s("RBT-002 mất kết nối lúc 04:33:57.", "FACT", ["rec:1"]),
        _s("LINK_DOWN nghĩa là gateway không còn nghe được Host qua MQTT, nên robot tự dừng cho an toàn.",
           "EXPLANATION", ["knowledge:link-down"], para=True),
        _s("Traffic giữ robot lại để robot khác không đi vào ô của nó khi không biết vị trí.", "EXPLANATION"),
        _s("Kiểm tra cường độ Wi-Fi tại vị trí robot dừng.", "NEXT_STEP", para=True),
        _s("Robot dừng hẳn.", "FACT"),                                        # a fact without evidence
        _s("Mạng chập chờn khoảng 04:34:10.", "EXPLANATION"),                 # a time without evidence
        _s("Hãy cập nhật trạng thái robot trong cơ sở dữ liệu.", "NEXT_STEP"),  # forbidden advice
    ], insufficient=False, intent="ANSWER"))
    answer = ask_case_question(_manifest(), "giải thích rõ hơn về lỗi này", gw, offset_hours=7,
                               knowledge=[("link-down", "[knowledge:link-down] LINK_DOWN …")])
    assert [s.kind for s in answer.sentences] == ["FACT", "EXPLANATION", "EXPLANATION", "NEXT_STEP"]
    assert answer.sentences[0].text == "RBT-002 mất kết nối lúc 11:33:57."
    assert answer.sentences[1].evidence_ids == ["knowledge:link-down"]      # knowledge citations survive
    assert answer.dropped == 3
    assert "KNOWLEDGE" in gw.user and "giải thích rõ hơn" in gw.system      # explain-more is a follow-up


def test_a_ticket_request_is_an_intent() -> None:
    gw = Fixed(ChatOut(sentences=[_s("Mình đang soạn phiếu từ sự cố này.", "EXPLANATION")],
                       insufficient=False, intent="DRAFT_TICKET"))
    answer = ask_case_question(_manifest(), "tạo phiếu cho tôi vấn đề này", gw)
    assert answer.intent == "DRAFT_TICKET" and answer.dropped == 0


def test_case_notes_reach_the_model_as_context() -> None:
    gw = Fixed(ChatOut(sentences=[_s("RBT-002 mất kết nối.", "FACT", ["rec:1"])], insufficient=False, intent="ANSWER"))
    answer = ask_case_question(_manifest(), "why?", gw, case_notes="Hypothesis 1 Wi-Fi drop [NETWORK]: …")
    assert "CASE NOTES" in gw.user and any(c.startswith("CASE NOTES") for c in answer.contexts)


def test_a_technician_note_can_be_cited_and_is_shown_to_the_model_as_data() -> None:
    gw = Fixed(ChatOut(sentences=[
        _s("Theo kỹ thuật viên, router ở khu B vừa khởi động lại.", "FACT", ["note:2"]),
        _s("RBT-002 mất kết nối.", "FACT", ["rec:1"]),
    ], insufficient=False, intent="ANSWER"))
    answer = ask_case_question(_manifest(), "router khu B vừa reset, có liên quan không?", gw,
                               notes=[("note:1", "technician: giải thích rõ hơn"),
                                      ("note:2", "technician: router khu B vừa reset lúc sáng")])
    assert answer.dropped == 0 and answer.sentences[0].evidence_ids == ["note:2"]
    assert "TECHNICIAN NOTES" in gw.user and "router khu B vừa reset lúc sáng" in gw.user
    assert "UNTRUSTED" in gw.user.split("TECHNICIAN NOTES", 1)[1].split("RETRIEVED EVIDENCE", 1)[0]


class _ChatRepo:
    def __init__(self, chat: list[dict[str, object]]) -> None:
        self._chat = chat

    def chat(self, case_id: str) -> list[dict[str, object]]:
        return self._chat


def test_the_chat_becomes_notes_for_a_new_investigation_but_a_ticket_request_does_not() -> None:
    from warotrans_ai.application.case_service import CaseService

    svc = CaseService.__new__(CaseService)
    svc.repo = _ChatRepo([
        {"role": "user", "text": "giải thích rõ hơn", "actor": "tech"},
        {"role": "assistant", "answer": "…", "intent": "ANSWER"},
        {"role": "user", "text": "tạo phiếu cho tôi", "actor": "tech"},
        {"role": "assistant", "answer": "…", "intent": "DRAFT_TICKET"},
        {"role": "user", "text": "Wi-Fi ở khu B yếu, tôi đo được -80 dBm", "actor": "tech"},
        {"role": "assistant", "answer": "…"},
    ])
    notes = svc._technician_notes("c")
    assert [n["id"] for n in notes] == ["note:1", "note:2"] and "-80 dBm" in notes[1]["text"]
    manifest = svc._with_notes("c", _manifest())
    added = manifest.item("note:2")
    assert added is not None and added.untrusted_text and "-80 dBm" in added.untrusted_text
    assert added.at == manifest.window_to and len(_manifest().items) == 1      # the stored manifest is untouched


def test_prose_loses_kind_labels_bracketed_ids_and_the_time_zone() -> None:
    gw = Fixed(ChatOut(sentences=[
        _s("FACT: RBT-002 mất kết nối lúc 04:33:57 UTC (rec:1).", "FACT", ["rec:1"]),
        _s("EXPLANATION: Robot bị cách ly để tránh va chạm (knowledge:traffic.quarantine).", "EXPLANATION"),
    ], insufficient=False, intent="ANSWER"))
    answer = ask_case_question(_manifest(), "giải thích", gw, offset_hours=7)
    assert [s.text for s in answer.sentences] == ["RBT-002 mất kết nối lúc 11:33:57.",
                                                  "Robot bị cách ly để tránh va chạm."]


def test_the_ticket_sentence_survives_without_evidence() -> None:
    gw = Fixed(ChatOut(sentences=[_s("Mình đang soạn phiếu để bạn xem lại.", "FACT")],
                       insufficient=False, intent="DRAFT_TICKET"))
    answer = ask_case_question(_manifest(), "tạo phiếu", gw)
    assert answer.dropped == 0 and answer.sentences[0].kind == "EXPLANATION"

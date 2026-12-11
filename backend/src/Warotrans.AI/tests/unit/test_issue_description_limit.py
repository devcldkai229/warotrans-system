"""The IssueReport draft always fits the Host's limit (2000 characters, Operations IssueModels.cs); the diagnosis is
kept whole first, the chat notes and explanation are shortened (2026-12-06: a 2174-character draft was refused)."""

from warotrans_ai.application.case_service import ISSUE_DESCRIPTION_MAX, fit_description


def test_a_short_draft_keeps_everything() -> None:
    assert fit_description(["a", "", "b"], ["notes", "explained"]) == "a\nb\nnotes\nexplained"


def test_the_chat_part_is_shortened_and_the_diagnosis_kept_whole() -> None:
    core = ["[AI case c1] Robot lost its connection"] + [f"{i}. check step {'x' * 120}" for i in range(10)]
    extra = ["Technician notes (case chat):", "- technician: summary", "AI explanation (case chat): " + "y" * 900]
    text = fit_description(core, extra)
    assert len(text) <= ISSUE_DESCRIPTION_MAX
    assert text.startswith("\n".join(core))
    assert "Technician notes (case chat):" in text
    assert text.endswith("…")


def test_an_over_long_diagnosis_is_cut_at_the_limit() -> None:
    text = fit_description(["z" * 5000], ["more"])
    assert len(text) == ISSUE_DESCRIPTION_MAX and text.endswith("…") and "more" not in text

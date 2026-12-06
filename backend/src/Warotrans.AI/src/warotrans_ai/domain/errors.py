"""Domain errors (mapped to RFC 7807 problem codes by the API)."""

from __future__ import annotations


class DomainError(Exception):
    code = "domain_error"


class InvalidTransition(DomainError):
    code = "invalid_transition"

    def __init__(self, source: object, target: object) -> None:
        super().__init__(f"case cannot go from {source} to {target}")


class BudgetExceeded(DomainError):
    code = "budget_exhausted"


class ApprovalInvalid(DomainError):
    code = "approval_invalid"


class NotFound(DomainError):
    code = "not_found"


class StaleVersion(DomainError):
    code = "stale_version"

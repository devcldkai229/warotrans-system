# Production took over the resources of this stack (scripts/prod-migrate-state.sh writes RETIRED next to this file
# when it moves the state to envs/prod). From then on every plan here fails, so nothing can be created twice or
# destroyed from an old checkout. The stack stays only for history and for a rollback of the migration (runbook).
resource "terraform_data" "retired_guard" {
  lifecycle {
    precondition {
      condition     = !fileexists("${path.module}/RETIRED")
      error_message = "This stack is retired: production owns its resources (infrastructure/terraform/envs/prod, scripts/prod-*.sh)."
    }
  }
}

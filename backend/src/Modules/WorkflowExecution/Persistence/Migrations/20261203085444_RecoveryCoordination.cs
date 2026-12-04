using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.WorkflowExecution.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class RecoveryCoordination : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "decided_at",
                schema: "execution",
                table: "job_recovery_cases",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "decided_by",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "decision",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(30)",
                maxLength: 30,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "decision_note",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(500)",
                maxLength: 500,
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "escalated_at",
                schema: "execution",
                table: "job_recovery_cases",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "escalation_reason",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(500)",
                maxLength: 500,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "exception_kind",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(30)",
                maxLength: 30,
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "parent_case_id",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "pending_operator_id",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "priority",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(10)",
                maxLength: 10,
                nullable: false,
                defaultValue: "NORMAL");

            migrationBuilder.AddColumn<Guid>(
                name: "technician_id",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "trip_container_ids",
                schema: "execution",
                table: "job_recovery_cases",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "trip_no",
                schema: "execution",
                table: "job_recovery_cases",
                type: "integer",
                nullable: false,
                defaultValue: 1);

            migrationBuilder.AddColumn<string>(
                name: "waiting_reason",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(200)",
                maxLength: 200,
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "waiting_since",
                schema: "execution",
                table: "job_recovery_cases",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "recovery_case_events",
                schema: "execution",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    case_id = table.Column<Guid>(type: "uuid", nullable: false),
                    job_id = table.Column<Guid>(type: "uuid", nullable: false),
                    at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    actor_id = table.Column<Guid>(type: "uuid", nullable: true),
                    actor_role = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: true),
                    kind = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                    detail = table.Column<string>(type: "character varying(1000)", maxLength: 1000, nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("p_k_recovery_case_events", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "recovery_discrepancies",
                schema: "execution",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    case_id = table.Column<Guid>(type: "uuid", nullable: false),
                    job_id = table.Column<Guid>(type: "uuid", nullable: false),
                    container_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                    note = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    reported_by = table.Column<Guid>(type: "uuid", nullable: false),
                    reported_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    decision = table.Column<string>(type: "character varying(30)", maxLength: 30, nullable: true),
                    decided_by = table.Column<Guid>(type: "uuid", nullable: true),
                    decided_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("p_k_recovery_discrepancies", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "i_x_recovery_case_events_case_id_at",
                schema: "execution",
                table: "recovery_case_events",
                columns: new[] { "case_id", "at" });

            migrationBuilder.CreateIndex(
                name: "i_x_recovery_case_events_job_id",
                schema: "execution",
                table: "recovery_case_events",
                column: "job_id");

            migrationBuilder.CreateIndex(
                name: "i_x_recovery_discrepancies_case_id_container_id",
                schema: "execution",
                table: "recovery_discrepancies",
                columns: new[] { "case_id", "container_id" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "recovery_case_events",
                schema: "execution");

            migrationBuilder.DropTable(
                name: "recovery_discrepancies",
                schema: "execution");

            migrationBuilder.DropColumn(
                name: "decided_at",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "decided_by",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "decision",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "decision_note",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "escalated_at",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "escalation_reason",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "exception_kind",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "parent_case_id",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "pending_operator_id",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "priority",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "technician_id",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "trip_container_ids",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "trip_no",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "waiting_reason",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "waiting_since",
                schema: "execution",
                table: "job_recovery_cases");
        }
    }
}

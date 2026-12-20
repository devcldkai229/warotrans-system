using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.Transportation.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddInspectionCases : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "inspection_cases",
                schema: "transportation",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    transport_request_id = table.Column<Guid>(type: "uuid", nullable: false),
                    detail_id = table.Column<Guid>(type: "uuid", nullable: false),
                    container_id = table.Column<Guid>(type: "uuid", nullable: false),
                    warehouse_id = table.Column<Guid>(type: "uuid", nullable: false),
                    status = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    job_id = table.Column<Guid>(type: "uuid", nullable: false),
                    job_no = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                    job_step_id = table.Column<Guid>(type: "uuid", nullable: true),
                    step_key = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: true),
                    robot_id = table.Column<Guid>(type: "uuid", nullable: true),
                    endpoint_id = table.Column<Guid>(type: "uuid", nullable: true),
                    defects = table.Column<string>(type: "jsonb", nullable: false),
                    failure_note = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false),
                    failed_by = table.Column<Guid>(type: "uuid", nullable: true),
                    failed_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    issue_id = table.Column<Guid>(type: "uuid", nullable: true),
                    issue_resolved_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    original_storage_location_id = table.Column<Guid>(type: "uuid", nullable: true),
                    original_endpoint_id = table.Column<Guid>(type: "uuid", nullable: false),
                    original_level_no = table.Column<short>(type: "smallint", nullable: true),
                    disposition = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: true),
                    good_quantity = table.Column<decimal>(type: "numeric(18,3)", precision: 18, scale: 3, nullable: true),
                    report_note = table.Column<string>(type: "character varying(1000)", maxLength: 1000, nullable: true),
                    scanned_barcode = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    reported_by = table.Column<Guid>(type: "uuid", nullable: true),
                    reported_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    approval_required = table.Column<bool>(type: "boolean", nullable: false),
                    decided_by = table.Column<Guid>(type: "uuid", nullable: true),
                    decided_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    rejection_reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    trip_id = table.Column<Guid>(type: "uuid", nullable: true),
                    redelivery_job_id = table.Column<Guid>(type: "uuid", nullable: true),
                    redelivery_job_no = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: true),
                    move_requested_by = table.Column<Guid>(type: "uuid", nullable: true),
                    move_requested_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    outcome = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: true),
                    closed_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    closed_by = table.Column<Guid>(type: "uuid", nullable: true),
                    reminded_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    version = table.Column<int>(type: "integer", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("p_k_inspection_cases", x => x.id);
                    table.ForeignKey(
                        name: "f_k_inspection_cases_transport_request_details_detail_id",
                        column: x => x.detail_id,
                        principalSchema: "transportation",
                        principalTable: "transport_request_details",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "i_x_inspection_cases_detail_id",
                schema: "transportation",
                table: "inspection_cases",
                column: "detail_id");

            migrationBuilder.CreateIndex(
                name: "i_x_inspection_cases_issue_id",
                schema: "transportation",
                table: "inspection_cases",
                column: "issue_id");

            migrationBuilder.CreateIndex(
                name: "i_x_inspection_cases_job_id_container_id",
                schema: "transportation",
                table: "inspection_cases",
                columns: new[] { "job_id", "container_id" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "i_x_inspection_cases_status",
                schema: "transportation",
                table: "inspection_cases",
                column: "status");

            migrationBuilder.CreateIndex(
                name: "ux_inspection_cases_open_per_container",
                schema: "transportation",
                table: "inspection_cases",
                columns: new[] { "transport_request_id", "container_id" },
                unique: true,
                filter: "status <> 'CLOSED'");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "inspection_cases",
                schema: "transportation");
        }
    }
}

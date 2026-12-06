using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.WorkflowExecution.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class DispatchReservations : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "reserved_at",
                schema: "execution",
                table: "jobs",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "reserved_by",
                schema: "execution",
                table: "jobs",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "reserved_robot_id",
                schema: "execution",
                table: "jobs",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "rescue_endpoint_id",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "rescue_mode",
                schema: "execution",
                table: "job_recovery_cases",
                type: "character varying(20)",
                maxLength: 20,
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "rescue_requested_at",
                schema: "execution",
                table: "job_recovery_cases",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "rescue_requested_by",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "rescue_robot_id",
                schema: "execution",
                table: "job_recovery_cases",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "i_x_jobs_reserved_robot_id",
                schema: "execution",
                table: "jobs",
                column: "reserved_robot_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "i_x_jobs_reserved_robot_id",
                schema: "execution",
                table: "jobs");

            migrationBuilder.DropColumn(
                name: "reserved_at",
                schema: "execution",
                table: "jobs");

            migrationBuilder.DropColumn(
                name: "reserved_by",
                schema: "execution",
                table: "jobs");

            migrationBuilder.DropColumn(
                name: "reserved_robot_id",
                schema: "execution",
                table: "jobs");

            migrationBuilder.DropColumn(
                name: "rescue_endpoint_id",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "rescue_mode",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "rescue_requested_at",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "rescue_requested_by",
                schema: "execution",
                table: "job_recovery_cases");

            migrationBuilder.DropColumn(
                name: "rescue_robot_id",
                schema: "execution",
                table: "job_recovery_cases");
        }
    }
}

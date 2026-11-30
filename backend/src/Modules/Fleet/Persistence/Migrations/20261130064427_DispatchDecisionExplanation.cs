using System.Text.Json;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.Fleet.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class DispatchDecisionExplanation : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<JsonDocument>(
                name: "alternatives",
                schema: "fleet",
                table: "dispatch_decisions",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<JsonDocument>(
                name: "explanation",
                schema: "fleet",
                table: "dispatch_decisions",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "selection_source",
                schema: "fleet",
                table: "dispatch_decisions",
                type: "character varying(20)",
                maxLength: 20,
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "alternatives",
                schema: "fleet",
                table: "dispatch_decisions");

            migrationBuilder.DropColumn(
                name: "explanation",
                schema: "fleet",
                table: "dispatch_decisions");

            migrationBuilder.DropColumn(
                name: "selection_source",
                schema: "fleet",
                table: "dispatch_decisions");
        }
    }
}

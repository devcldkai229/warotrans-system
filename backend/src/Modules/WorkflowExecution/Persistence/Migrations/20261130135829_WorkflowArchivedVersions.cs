using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.WorkflowExecution.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class WorkflowArchivedVersions : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "archived_at",
                schema: "execution",
                table: "workflows",
                type: "timestamp with time zone",
                nullable: true);

            // One PUBLISHED version per code: the older PUBLISHED versions become ARCHIVED (the highest one stays).
            migrationBuilder.Sql("""
                UPDATE execution.workflows w
                SET status = 'ARCHIVED', archived_at = now()
                WHERE w.status = 'PUBLISHED'
                  AND EXISTS (
                      SELECT 1 FROM execution.workflows n
                      WHERE n.code = w.code AND n.status = 'PUBLISHED' AND n.version_no > w.version_no);
                """);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("UPDATE execution.workflows SET status = 'PUBLISHED' WHERE status = 'ARCHIVED';");

            migrationBuilder.DropColumn(
                name: "archived_at",
                schema: "execution",
                table: "workflows");
        }
    }
}

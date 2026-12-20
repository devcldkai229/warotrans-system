using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.WorkflowExecution.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AllowRetryOfFailedContainer : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "i_x_job_containers_transport_request_id_container_id",
                schema: "execution",
                table: "job_containers");

            migrationBuilder.CreateIndex(
                name: "i_x_job_containers_transport_request_id_container_id",
                schema: "execution",
                table: "job_containers",
                columns: new[] { "transport_request_id", "container_id" },
                unique: true,
                filter: "status NOT IN ('FAILED', 'CANCELLED')");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "i_x_job_containers_transport_request_id_container_id",
                schema: "execution",
                table: "job_containers");

            migrationBuilder.CreateIndex(
                name: "i_x_job_containers_transport_request_id_container_id",
                schema: "execution",
                table: "job_containers",
                columns: new[] { "transport_request_id", "container_id" },
                unique: true);
        }
    }
}

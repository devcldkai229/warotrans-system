using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WaroTrans.Fleet.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class RobotOperatingLimits : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<double>(
                name: "max_speed_mps",
                schema: "fleet",
                table: "robots",
                type: "double precision",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "min_dispatch_battery_percent",
                schema: "fleet",
                table: "robots",
                type: "numeric",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "max_speed_mps",
                schema: "fleet",
                table: "robots");

            migrationBuilder.DropColumn(
                name: "min_dispatch_battery_percent",
                schema: "fleet",
                table: "robots");
        }
    }
}

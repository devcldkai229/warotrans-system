using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Features.Dispatch;
using WaroTrans.Fleet.Features.Shared;
using WaroTrans.Fleet.Persistence;

namespace WaroTrans.Fleet.Features.RobotOperatingLimits;

/// <summary>Either field left null means the fleet default (battery) or the robot's own tuned speed.</summary>
public sealed record SetRobotOperatingLimitsRequest(decimal? MinDispatchBatteryPercent, double? MaxSpeedMps);

/// <summary>
/// Per-robot operating limits: the battery level below which it takes no new Job, and its cruise speed. The speed
/// travels with every NAVIGATE (at most <see cref="MaxSpeedMps"/>); left empty, the robot keeps its own tuned speed.
/// </summary>
public static class RobotOperatingLimitsEndpoint
{
    public const decimal MaxBatteryPercent = 95m;
    public const double MinSpeedMps = 0.05;
    /// <summary>The fleet's speed ceiling: no robot may be set faster than this (operator decision 2026-12-06).</summary>
    public const double MaxSpeedMps = RobotSpeedOptions.FleetMaxMps;

    public static RouteGroupBuilder MapSetRobotOperatingLimits(this RouteGroupBuilder group)
    {
        group.MapPut("/robots/{id:guid}/operating-limits", async (
                Guid id, SetRobotOperatingLimitsRequest request, FleetDbContext db, IOptions<BatteryOptions> battery,
                IOptions<RobotSpeedOptions> speeds, TimeProvider clock, CancellationToken cancellationToken) =>
            {
                var critical = battery.Value.CriticalPercent;
                // Never negative: the floor is above the critical level, itself above zero.
                if (request.MinDispatchBatteryPercent is { } min && (min < 0 || min <= critical || min > MaxBatteryPercent))
                {
                    throw new DomainValidationException(
                        $"The minimum battery for new work must be above the critical level ({critical} %) and at most {MaxBatteryPercent} %.",
                        "robot_min_battery_invalid");
                }

                var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == id, cancellationToken)
                    ?? throw new NotFoundException($"Robot '{id}' was not found.", "robot_not_found");

                // The robot's own ceiling: 0.4 m/s for the fleet, lower for a robot whose drive needs it (RBT-002 0.30).
                var ceiling = speeds.Value.CeilingFor(robot.Code);
                if (request.MaxSpeedMps is { } speed && (double.IsNaN(speed) || speed < MinSpeedMps || speed > ceiling + 1e-9))
                {
                    throw new DomainValidationException(
                        $"The speed must be between {MinSpeedMps} and {ceiling} m/s for {robot.Code}, or empty for the robot's own speed.",
                        "robot_speed_invalid");
                }
                robot.MinDispatchBatteryPercent = request.MinDispatchBatteryPercent;
                robot.MaxSpeedMps = request.MaxSpeedMps is { } s ? Math.Round(s, 2) : null;
                robot.UpdatedAt = clock.GetUtcNow();
                await db.SaveChangesAsync(cancellationToken);
                return Results.Ok(RobotResponse.From(robot, speeds.Value));
            })
            .RequireRoles(AppRoles.AdminOrTechnician)
            .RequireRobotScope()
            .Audited("robot.operating_limits_set", "ROBOT", "id")
            .WithName("SetRobotOperatingLimits")
            .WithSummary("Set a robot's minimum battery for new work and its cruise speed")
            .WithTags("Robots");

        return group;
    }
}

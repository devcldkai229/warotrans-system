using Microsoft.EntityFrameworkCore;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Persistence;

namespace WaroTrans.Fleet.Features.Deployment;

internal sealed class FleetDeploymentSummary(FleetDbContext db, IFleetModule fleet) : IFleetDeploymentSummary
{
    private static readonly RobotCommandStatus[] InFlight = [RobotCommandStatus.SENT, RobotCommandStatus.ACKED, RobotCommandStatus.RUNNING];

    public async Task<IReadOnlyList<RobotDeploymentState>> GetAsync(CancellationToken cancellationToken = default)
    {
        var robots = await db.Robots.AsNoTracking().OrderBy(r => r.Code).ToListAsync(cancellationToken);
        var commands = await db.RobotCommands.AsNoTracking()
            .Where(c => InFlight.Contains(c.Status))
            .Select(c => new { c.RobotId, c.Type, c.Status })
            .ToListAsync(cancellationToken);

        var result = new List<RobotDeploymentState>(robots.Count);
        foreach (var robot in robots)
        {
            var mine = commands.Where(c => c.RobotId == robot.Id).Select(c => $"{c.Type}:{c.Status}").ToList();
            var snapshot = await fleet.GetRobotAsync(robot.Id, cancellationToken);
            var manual = snapshot?.InManualMode == true;
            string? reason = null;
            if (mine.Count > 0)
            {
                reason = "command_in_flight";
            }
            else if (robot.IsOnline && robot.NavigationStatus is NavigationStatus.NAVIGATING or NavigationStatus.PAUSED)
            {
                reason = "navigating";
            }
            else if (robot.IsOnline && manual)
            {
                reason = "manual_drive";
            }

            result.Add(new RobotDeploymentState(
                robot.Code,
                robot.IsEnabled,
                robot.IsOnline,
                robot.Status.ToString(),
                robot.NavigationStatus?.ToString(),
                robot.MotionHeld,
                manual,
                mine,
                robot.LastTelemetryAt,
                reason is null,
                reason));
        }

        return result;
    }
}

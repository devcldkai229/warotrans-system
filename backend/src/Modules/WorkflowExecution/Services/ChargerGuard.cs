using Microsoft.EntityFrameworkCore;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Enums;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// One robot at the charger, the other one waits at a queue point away from it (operator rule, lab 2026-12-14).
/// <para>
/// MAP-ONE-V032 stacks PARKING-A, CHARGE and PARKING-B in one column (0.55 m apart) whose only way in and out is the
/// EAST-N / QUEUE-B / EAST-S strip in front of it. Lab 2026-12-14 (J141226001): RBT-002 drove to charge while RBT-001,
/// idle, was sent back to a parking place of that column; its way crossed ZONE-CHARGE, the two held ZONE-CHARGE against
/// each other (Capacity both ways), the charge NAVIGATE failed NAVIGATION_BLOCKED, and RBT-001 was sent to PARKING-B
/// again right after RBT-002 had docked. In that column nothing can back off: a lock there cannot be broken.
/// </para>
/// <para>
/// So while a robot is on its way to a charger or stands at one, every place within <see cref="NeighbourhoodMeters"/> of
/// that charger (its parking places and the queue point in front of it) is fenced off for every other robot: no idle
/// return, make-way, parking swap, cancel destination or deadlock retreat goes there. An idle robot already standing in
/// the fence is sent to a free queue point outside it, and a robot sent to charge waits until the fence is empty. The
/// fence opens again once the robot has left the charger: the other robot then goes back to a parking place.
/// </para>
/// </summary>
public static class ChargerGuard
{
    /// <summary>Places this close to an occupied charger are fenced off for the other robots (V032: parkings 0.55 m, QUEUE-B 0.67 m).</summary>
    public const double NeighbourhoodMeters = 1.0;

    /// <summary>A robot this close to a charger stands at it (charging, waiting to be plugged in, or just docked).</summary>
    public const double AtChargerMeters = 0.35;

    /// <summary>A charger taken by a robot (driving there, or standing at it).</summary>
    public sealed record Occupied(Guid RobotId, Guid ChargerId, string ChargerCode, double X, double Y);

    /// <summary>
    /// The chargers on the map a robot is heading to (a live ROBOT_CHARGING Job) or stands at (within
    /// <see cref="AtChargerMeters"/>, not driving).
    /// <para>
    /// A robot that only drives past a charger does not take it (lab 2026-12-15): RBT-001, going home to PARKING-A along
    /// the V032 column, came within 0.35 m of EP-CHARGE; RBT-002, parked at PARKING-B, was then "in the fence" and sent
    /// away to EP-QUEUE-A, and its way there ran through ZONE-PARKING-A where RBT-001 had just parked: both stood for good.
    /// </para>
    /// </summary>
    public static async Task<IReadOnlyList<Occupied>> OccupiedAsync(
        WorkflowExecutionDbContext db, IFleetModule fleet, INavigationModule navigation, Guid mapVersionId,
        CancellationToken cancellationToken)
    {
        var chargers = (await navigation.GetEndpointsOnMapAsync(mapVersionId, cancellationToken))
            .Where(e => e.IsEnabled && e.EndpointType == EndpointType.CHARGER)
            .ToList();
        if (chargers.Count == 0)
        {
            return [];
        }

        var occupied = new List<Occupied>();
        foreach (var robot in await fleet.GetRobotsOnMapAsync(mapVersionId, cancellationToken))
        {
            if (StandingAt(robot, chargers) is { } at)
            {
                occupied.Add(new Occupied(robot.Id, at.Id, at.Code, at.X, at.Y));
            }
        }

        // On its way to charge: the MOVE target of a live ROBOT_CHARGING Job (the charger it was given).
        var live = new[] { JobStatus.CREATED, JobStatus.QUEUED, JobStatus.ASSIGNED, JobStatus.RUNNING, JobStatus.PAUSED, JobStatus.REASSIGNING };
        var chargeWorkflows = await db.Workflows.AsNoTracking()
            .Where(w => w.Code == Features.RobotCare.RobotCareService.ChargeWorkflow)
            .Select(w => w.Id)
            .ToListAsync(cancellationToken);
        if (chargeWorkflows.Count > 0)
        {
            var heading = await db.JobSteps.AsNoTracking()
                .Where(s => s.StepType == StepType.MOVE && s.TargetEndpointId != null
                            && chargeWorkflows.Contains(s.JobTask.Job.WorkflowId) && live.Contains(s.JobTask.Job.Status))
                .Select(s => new { s.JobTask.JobId, Target = s.TargetEndpointId!.Value })
                .ToListAsync(cancellationToken);
            var jobIds = heading.Select(h => h.JobId).Distinct().ToList();
            var robots = await db.JobRobotAssignments.AsNoTracking()
                .Where(a => jobIds.Contains(a.JobId) && a.EndedAt == null)
                .Select(a => new { a.JobId, a.RobotId })
                .ToListAsync(cancellationToken);
            foreach (var h in heading)
            {
                if (chargers.FirstOrDefault(c => c.Id == h.Target) is not { } charger)
                {
                    continue;
                }

                foreach (var r in robots.Where(r => r.JobId == h.JobId))
                {
                    if (!occupied.Any(o => o.RobotId == r.RobotId && o.ChargerId == charger.Id))
                    {
                        occupied.Add(new Occupied(r.RobotId, charger.Id, charger.Code, charger.X, charger.Y));
                    }
                }
            }
        }

        return occupied;
    }

    /// <summary>
    /// The charger the robot stands at; null when none, or when it only drives past one (a Job MOVE or a trip home through
    /// the charger's spot: lab 2026-12-15). A robot on its way to charge is counted from its charge Job instead.
    /// </summary>
    public static EndpointPoseWithType? StandingAt(RobotSnapshot robot, IReadOnlyList<EndpointPoseWithType> chargers) =>
        robot.Status == WaroTrans.Fleet.Enums.RobotStatus.EXECUTING
            ? null
            : chargers.FirstOrDefault(c => c.EndpointType == EndpointType.CHARGER
                && Dist(robot.PoseX, robot.PoseY, c.X, c.Y) <= Math.Max(AtChargerMeters, c.PositionTolerance));

    /// <summary>The charger whose fence (taken by another robot than <paramref name="robotId"/>) covers (x, y); null: none.</summary>
    public static Occupied? FenceAt(double x, double y, IReadOnlyList<Occupied> occupied, Guid robotId) =>
        occupied.FirstOrDefault(o => o.RobotId != robotId && Dist(x, y, o.X, o.Y) <= NeighbourhoodMeters);

    /// <summary>
    /// The place lies in the fence of a charger another robot takes. A charger itself is never fenced here (whether it is
    /// free is decided as before: a robot on it makes it taken).
    /// </summary>
    public static bool Fenced(EndpointPoseWithType e, IReadOnlyList<Occupied> occupied, Guid robotId) =>
        e.EndpointType != EndpointType.CHARGER && FenceAt(e.X, e.Y, occupied, robotId) is not null;

    /// <summary>The places of <paramref name="endpoints"/> the robot may still be sent to (none fenced for it).</summary>
    public static IReadOnlyList<EndpointPoseWithType> Usable(
        IReadOnlyList<EndpointPoseWithType> endpoints, IReadOnlyList<Occupied> occupied, Guid robotId) =>
        occupied.Count == 0 ? endpoints : endpoints.Where(e => !Fenced(e, occupied, robotId)).ToList();

    private static double Dist(double ax, double ay, double bx, double by) => Math.Sqrt(Math.Pow(ax - bx, 2) + Math.Pow(ay - by, 2));
}

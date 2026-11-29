using System.Text.Json;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// STEP_BACK ("Zones" traffic, lab 2026-11-28): two robots with work that wait for each other while standing too close
/// to drive past or turn away (RBT-001 / RBT-002 3 cm apart at QUEUE-B, 2026-11-26) cannot be parted by a retreat
/// NAVIGATE: Nav2 sees the other robot in its footprint and backs and turns into it. Instead one of them backs straight
/// off (<see cref="StepBackMeters"/>), the one whose reverse line takes it away from the other; traffic grants that line
/// like any plan and the robot checks the floor behind it. It then waits like a robot that backed off (until the other
/// robot's MOVE is over) and drives on.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Set on a MOVE whose robot is to step back (distance, m) once its cancelled NAVIGATE has ended.</summary>
    public const string StepBackKey = "stepBackMeters";

    /// <summary>The STEP_BACK command sent for that MOVE, and when.</summary>
    public const string StepBackCommandKey = "stepBackCommandId";
    public const string StepBackSinceKey = "stepBackSince";

    /// <summary>How far a robot steps back.</summary>
    public const double StepBackMeters = 0.30;

    /// <summary>Set on that MOVE: the turn (rad, + = left) after backing off, away from the other robot.</summary>
    public const string StepBackTurnKey = "stepBackTurnRad";

    /// <summary>How far a robot turns away after stepping back (about 35 degrees).</summary>
    public const double StepBackTurnRadians = 0.6;

    /// <summary>
    /// The turn after a step back (+ = left): away from the other robot, so the next plan leaves the line the two met on
    /// (lab 2026-11-29: RBT-001 backed straight off, again and again, and drove straight back at RBT-002). The other robot
    /// on the left: turn right; on the right or straight ahead: turn left.
    /// </summary>
    public static double StepBackTurn(double x, double y, double yaw, double otherX, double otherY)
    {
        var cross = Math.Cos(yaw) * (otherY - y) - Math.Sin(yaw) * (otherX - x);
        var distance = Math.Sqrt(Math.Pow(otherX - x, 2) + Math.Pow(otherY - y, 2));
        // Nearly head-on (within ~6 degrees of the heading): left, the side people keep to in the lab.
        return distance > 1e-6 && cross / distance > 0.1 ? -StepBackTurnRadians : StepBackTurnRadians;
    }

    /// <summary>Centre to centre: closer than this, a deadlocked pair is parted by a step back first.</summary>
    public const double StepBackTriggerMeters = 0.80;

    /// <summary>A STEP_BACK with no result after this long is given up (the MOVE goes on as a plain retreat hold).</summary>
    public const double StepBackTimeoutSeconds = 25;

    /// <summary>
    /// Of a deadlocked pair standing closer than <see cref="StepBackTriggerMeters"/>, the robot that steps back: the
    /// <paramref name="preferred"/> one (the loser) when backing straight off takes it away from the other, else the other
    /// one when that works for it. Null: neither (they are not that close, a pose is unknown, or both face away).
    /// </summary>
    private async Task<OpenMove?> StepBackChoiceAsync(OpenMove preferred, OpenMove other, CancellationToken cancellationToken)
    {
        var a = await fleet.GetRobotAsync(preferred.RobotId, cancellationToken);
        var b = await fleet.GetRobotAsync(other.RobotId, cancellationToken);
        if (a is null || b is null || a.MotionHeld || b.MotionHeld)
        {
            return null;
        }

        var d = Math.Sqrt(Math.Pow(a.PoseX - b.PoseX, 2) + Math.Pow(a.PoseY - b.PoseY, 2));
        if (d > StepBackTriggerMeters)
        {
            return null;
        }

        // Backing off along -heading moves it away from the other robot when that direction points away from it.
        static bool BacksAway(double x, double y, double yaw, double ox, double oy) =>
            -Math.Cos(yaw) * (x - ox) - Math.Sin(yaw) * (y - oy) > 0.05;

        if (BacksAway(a.PoseX, a.PoseY, a.PoseYaw, b.PoseX, b.PoseY))
        {
            return preferred;
        }

        return BacksAway(b.PoseX, b.PoseY, b.PoseYaw, a.PoseX, a.PoseY) ? other : null;
    }

    /// <summary>
    /// "Zones" traffic: whether a robot backing off can get to (x, y) without driving through a zone the other robot
    /// holds, on the bundle's static costmap (A*). Other traffic models, or no bundle: always true.
    /// </summary>
    private async Task<Func<double, double, bool>> RetreatReachableAsync(
        WaroTrans.Fleet.Contracts.RobotSnapshot robot, Guid winnerId, CancellationToken cancellationToken)
    {
        var dir = trafficOptions?.Value.SemanticMapDirectory?.Trim();
        if (trafficOptions?.Value.ZonesOnlyRequested != true || segmentedTraffic is null
            || string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
        {
            return (_, _) => true;
        }

        var grid = Services.RouteCostEvaluator.FromBundle(dir);
        var policy = WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(dir, robot.CurrentMapVersionId, "");
        if (grid is null || policy is null || policy.TrafficZones.IsDefaultOrEmpty)
        {
            return (_, _) => true;
        }

        var snapshot = await segmentedTraffic.GetTrafficSnapshotAsync(cancellationToken);
        var theirs = snapshot.Resources
            .Where(r => r.ResourceId.StartsWith("zone:", StringComparison.Ordinal)
                        && r.Holders.Contains(winnerId) && !r.Holders.Contains(robot.Id))
            .Select(r => r.ResourceId["zone:".Length..])
            .ToHashSet(StringComparer.Ordinal);
        if (theirs.Count == 0)
        {
            return (_, _) => true;
        }

        // The body beside the line, not only its centre: backing off from NORTH to QUEUE-A the body brushed ROOM-B at the
        // turn, which the other robot held (sim V029 2026-11-29: "reachable" by the centre line, refused by traffic).
        var (_, halfWidth, _) = trafficOptions.Value.FootprintOf(robot.Code);
        var reach = halfWidth + Math.Max(0, trafficOptions.Value.LocalizationMarginMeters);
        return (x, y) =>
        {
            var route = Services.RouteCostEvaluator.Plan(grid, robot.PoseX, robot.PoseY, x, y);
            if (!route.Found)
            {
                return false;
            }

            foreach (var (c, r) in route.Cells)
            {
                var (cx, cy) = grid.Center(c, r);
                if (WaroTrans.Fleet.Traffic.SemanticReservation.BodyZoneCodes(policy, cx, cy, reach).Overlaps(theirs))
                {
                    return false;
                }
            }

            return true;
        };
    }

    /// <summary>
    /// Cancels the robot's NAVIGATE and marks its MOVE to step back first (sent from <see cref="StartMoveAsync"/> once
    /// that NAVIGATE has ended), then to wait like a robot that backed off.
    /// </summary>
    private async Task<bool> StepBackAsync(OpenMove move, Guid winnerId, Guid winnerStepId, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(move.RobotId, cancellationToken);
        var winner = await fleet.GetRobotAsync(winnerId, cancellationToken);
        if (robot is null || winner is null)
        {
            return false;
        }

        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            var job = await LoadJobAsync(move.JobId, cancellationToken);
            var (task, step) = OrderedSteps(job).First(x => x.Step.Id == move.StepId);
            if (job.Status != JobStatus.RUNNING || step.Status != JobStepStatus.EXECUTING
                || !step.OutputValues.TryGetValue(RobotCommandIdKey, out var oldEl) || oldEl.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var old = oldEl.GetGuid();
            var superseded = SupersededCommandIds(step.OutputValues);
            superseded.Add(old);
            var now = DateTimeOffset.UtcNow;
            step.OutputValues = new Dictionary<string, JsonElement>
            {
                [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded),
                [AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now),
                [AreaQueueZoneKey] = JsonSerializer.SerializeToElement(DeadlockRetreatZone),
                [RetreatFromStepKey] = JsonSerializer.SerializeToElement(winnerStepId),
                [RetreatFromRobotKey] = JsonSerializer.SerializeToElement(winnerId),
                [StepBackKey] = JsonSerializer.SerializeToElement(StepBackMeters),
                [StepBackTurnKey] = JsonSerializer.SerializeToElement(StepBackTurn(robot.PoseX, robot.PoseY, robot.PoseYaw, winner.PoseX, winner.PoseY)),
                [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(1)),
                ["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{DeadlockRetreatZone} (stepping back from {winner.Code})")
            };
            SetStepStatus(job, task, step, Key(step), JobStepStatus.WAITING, now);
            await SaveAndPublishAsync(cancellationToken);
            await fleet.CancelNavigationAsync(move.RobotId, old, cancellationToken);
            logger.LogWarning(
                "Deadlock: robot {Robot} (job {JobNo}) and robot {Winner} stand too close to pass; {Robot} steps back {Meters} m",
                robot.Code, job.JobNo, winner.Code, robot.Code, StepBackMeters);
            await RecordTrafficDecisionAsync(move.RobotId, "deadlock-step-back",
                FormattableString.Invariant($"job={job.JobNo}:from={winner.Code}:m={StepBackMeters:F2}"), cancellationToken);
            return true;
        }
        finally
        {
            AreaGate.Release();
        }
    }

    /// <summary>
    /// A MOVE marked to step back: sends the STEP_BACK once the robot has no NAVIGATE in flight, then waits for its result.
    /// False: the MOVE waits (looks again in a second). Null: the step back is over (or could not be sent); the MOVE goes on
    /// (as a robot that backed off, it first waits for the other robot's MOVE).
    /// </summary>
    private async Task<bool?> StepBackPhaseAsync(
        Job job, JobTask task, JobStep step, string stepKey, Guid robotId, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues);
        bool Wait(string why)
        {
            outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(1));
            outputs["waitingFor"] = JsonSerializer.SerializeToElement($"area_queue:{DeadlockRetreatZone} ({why})");
            step.OutputValues = outputs;
            SetStepStatus(job, task, step, stepKey, JobStepStatus.WAITING, now);
            return false;
        }

        bool? Done()
        {
            outputs.Remove(StepBackKey);
            outputs.Remove(StepBackTurnKey);
            outputs.Remove(StepBackCommandKey);
            outputs.Remove(StepBackSinceKey);
            step.OutputValues = outputs;
            return null;
        }

        if (outputs.TryGetValue(StepBackCommandKey, out var cmdEl) && cmdEl.ValueKind == JsonValueKind.String)
        {
            var since = outputs.TryGetValue(StepBackSinceKey, out var s) ? s.GetDateTimeOffset() : now;
            var state = await fleet.GetCommandStatusAsync(cmdEl.GetGuid(), cancellationToken);
            if (state is { Status: "SENT" or "ACKED" or "RUNNING" } && (now - since).TotalSeconds < StepBackTimeoutSeconds)
            {
                return Wait("stepping back");
            }

            logger.LogInformation("Job {JobNo} {StepKey}: STEP_BACK {Command} ended {Status} {Outcome}",
                job.JobNo, stepKey, cmdEl.GetGuid(), state?.Status ?? "?", state?.Outcome ?? "-");
            return Done();
        }

        // The cancelled NAVIGATE has to end first (the robot runs one motion command at a time).
        if (await fleet.GetLatestCommandAsync(robotId, cancellationToken) is { Type: "NAVIGATE_TO_POSE", Status: "SENT" or "ACKED" or "RUNNING" })
        {
            return Wait("its cancelled goal to end before stepping back");
        }

        var meters = outputs.TryGetValue(StepBackKey, out var m) && m.ValueKind == JsonValueKind.Number ? m.GetDouble() : StepBackMeters;
        var turn = outputs.TryGetValue(StepBackTurnKey, out var t) && t.ValueKind == JsonValueKind.Number ? t.GetDouble() : 0.0;
        var id = await fleet.StepBackAndTurnAsync(robotId, meters, turn, "deadlock", cancellationToken);
        if (id is not { } sent)
        {
            logger.LogWarning("Job {JobNo} {StepKey}: STEP_BACK could not be sent; the robot waits where it is", job.JobNo, stepKey);
            return Done();
        }

        outputs[StepBackCommandKey] = JsonSerializer.SerializeToElement(sent);
        outputs[StepBackSinceKey] = JsonSerializer.SerializeToElement(now);
        return Wait("stepping back");
    }
}

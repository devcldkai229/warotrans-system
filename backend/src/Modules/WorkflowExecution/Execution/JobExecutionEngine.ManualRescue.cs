using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Manual rescue (operator, 2026-12-14): "when RBT-002 waits for RBT-001 for ever, let a person drive any robot out of
/// the other one's way, so work goes on: not every deadlock can be parted by the fleet".
/// <para>
/// An Administrator or Technician starts it on one robot. The Host then, in this order: puts the robot's open MOVE (if it
/// has a Job) on hold where it is (its NAVIGATE cancelled and superseded, the step WAITING, nothing wakes it), withdraws
/// any trip to parking, frees the traffic it was granted but never entered, and sends MANUAL_RESCUE on: the robot drops
/// its goal and takes manual drive with Drive Assist forced on (its LiDAR corridor stops it 0.15 m short of anything),
/// the authority gate held open for it. The person drives it with the usual manual-drive lease. The deadlock breaker,
/// RobotCare and dispatch leave the robot alone meanwhile; the other robot is granted the way once it is free.
/// </para>
/// <para>
/// Ending it sends MANUAL_RESCUE off and wakes the MOVE: it plans again from where the robot now stands (traffic decides,
/// as always). The Job, its cargo and custody are untouched: nothing is failed, cancelled or handed over by a rescue.
/// </para>
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Output key of a MOVE held for a manual rescue: {"by","since","reason"}.</summary>
    public const string ManualRescueKey = "manualRescue";

    /// <summary>A rescue hold is never woken by the clock: only ending the rescue does (a day = never, see WakeDueWaitSteps).</summary>
    private const double ManualRescueHoldSeconds = 86_000;

    /// <summary>Robots under manual rescue now (robot → who, since when, the MOVE held).</summary>
    private static readonly ConcurrentDictionary<Guid, ManualRescueState> ManualRescues = new();

    public sealed record ManualRescueState(Guid RobotId, Guid? By, string? ByName, string Reason, DateTimeOffset Since, Guid? JobId, Guid? StepId, string? JobNo);

    /// <summary>The robot is being driven by hand to get it out of a deadlock: no breaker, RobotCare or dispatch move.</summary>
    public static bool InManualRescue(Guid robotId) => ManualRescues.ContainsKey(robotId);

    public static ManualRescueState? ManualRescueOf(Guid robotId) => ManualRescues.TryGetValue(robotId, out var s) ? s : null;

    /// <summary>Starts a manual rescue on the robot (see the class remarks). Idempotent for the same robot.</summary>
    public async Task<ManualRescueState> StartManualRescueAsync(
        Guid robotId, string? reason, Guid? actor, string? actorName, CancellationToken cancellationToken)
    {
        reason = string.IsNullOrWhiteSpace(reason) ? "deadlock" : reason.Trim()[..Math.Min(reason.Trim().Length, 300)];
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken)
                    ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        if (!robot.IsOnline)
        {
            throw new ConflictException($"Robot {robot.Code} is offline: it cannot be driven by hand.", "robot_offline");
        }

        if (ManualRescues.TryGetValue(robotId, out var running))
        {
            return running;
        }

        var now = DateTimeOffset.UtcNow;
        Guid? jobId = null, stepId = null;
        string? jobNo = null;
        Guid? navigateToCancel = null;
        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            if (await OpenStepOfAsync(robotId, cancellationToken) is { } open)
            {
                var job = await LoadJobAsync(open.JobId, cancellationToken);
                var (task, step) = OrderedSteps(job).First(x => x.Step.Id == open.StepId);
                var superseded = SupersededCommandIds(step.OutputValues);
                if (step.OutputValues.TryGetValue(RobotCommandIdKey, out var oldEl) && oldEl.ValueKind == JsonValueKind.String)
                {
                    navigateToCancel = oldEl.GetGuid();
                    superseded.Add(navigateToCancel.Value);
                }

                // Every leg it was about to drive (retreat, step back, queue point) is dropped: it plans again afterwards.
                step.OutputValues = new Dictionary<string, JsonElement>
                {
                    [SupersededCommandIdsKey] = JsonSerializer.SerializeToElement(superseded),
                    [AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now),
                    [WaitUntilKey] = JsonSerializer.SerializeToElement(now.AddSeconds(ManualRescueHoldSeconds)),
                    [ManualRescueKey] = JsonSerializer.SerializeToElement(new { by = actorName, byId = actor, since = now, reason }),
                    ["waitingFor"] = JsonSerializer.SerializeToElement($"manual rescue: driven by hand by {actorName ?? "a technician"}")
                };
                if (step.Status != JobStepStatus.WAITING)
                {
                    SetStepStatus(job, task, step, Key(step), JobStepStatus.WAITING, now);
                }

                await SaveAndPublishAsync(cancellationToken);
                (jobId, stepId, jobNo) = (job.Id, step.Id, job.JobNo);
            }

            ManualRescues[robotId] = running = new ManualRescueState(robotId, actor, actorName, reason, now, jobId, stepId, jobNo);
        }
        finally
        {
            AreaGate.Release();
        }

        if (navigateToCancel is { } cancel)
        {
            await fleet.CancelNavigationAsync(robotId, cancel, cancellationToken);
        }

        // A trip to parking or out of the way (positioning) ends too: nobody but the person drives it now.
        await fleet.YieldPositioningAsync(robotId, Guid.Empty, cancellationToken);
        if (segmentedTraffic is not null)
        {
            await segmentedTraffic.ReleaseUnenteredReservationAsync(robotId, 1, "MANUAL_RESCUE", cancellationToken);
        }

        if (await fleet.SetManualRescueAsync(robotId, true, reason, cancellationToken) is null)
        {
            logger.LogWarning("Manual rescue of {Robot}: MANUAL_RESCUE could not be sent; the robot may refuse manual drive", robot.Code);
        }

        lock (DeadlockSince)
        {
            DeadlockSince.Remove(robotId);
        }

        logger.LogWarning("Manual rescue: {Person} drives robot {Robot} by hand ({Reason}); job {JobNo} holds where it is",
            actorName ?? "a technician", robot.Code, reason, jobNo ?? "none");
        await RecordTrafficDecisionAsync(robotId, "manual-rescue-start",
            $"by={actorName}:job={jobNo ?? "-"}:reason={reason}", cancellationToken);
        return running;
    }

    /// <summary>
    /// Ends the manual rescue: MANUAL_RESCUE off, and the held MOVE plans again from where the robot stands. False when the
    /// robot was not under manual rescue.
    /// </summary>
    public async Task<bool> FinishManualRescueAsync(Guid robotId, string? actorName, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken)
                    ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        ManualRescues.TryRemove(robotId, out var state);
        await fleet.SetManualRescueAsync(robotId, false, null, cancellationToken);

        var resumed = false;
        await AreaGate.WaitAsync(cancellationToken);
        try
        {
            // The held MOVE (also after a Host restart, when only its outputs still say so).
            var held = await db.JobSteps.AsNoTracking()
                .Where(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.WAITING
                            && (s.JobTask.Job.Status == JobStatus.RUNNING || s.JobTask.Job.Status == JobStatus.RECOVERY_REQUIRED))
                .Select(s => new { s.Id, s.JobTask.JobId, s.ResolvedInputs, s.OutputValues })
                .ToListAsync(cancellationToken);
            foreach (var h in held.Where(h => h.OutputValues.ContainsKey(ManualRescueKey)
                                              && h.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String
                                              && r.GetGuid() == robotId))
            {
                var job = await LoadJobAsync(h.JobId, cancellationToken);
                var (_, step) = OrderedSteps(job).First(x => x.Step.Id == h.Id);
                var now = DateTimeOffset.UtcNow;
                var outputs = new Dictionary<string, JsonElement>(step.OutputValues);
                outputs.Remove(ManualRescueKey);
                outputs[AreaWaitSinceKey] = JsonSerializer.SerializeToElement(now);
                outputs[WaitUntilKey] = JsonSerializer.SerializeToElement(now);
                outputs["waitingFor"] = JsonSerializer.SerializeToElement("driving on after the manual rescue");
                step.OutputValues = outputs;
                await SaveAndPublishAsync(cancellationToken);
                resumed = true;
                logger.LogWarning("Manual rescue of {Robot} ended by {Person}: job {JobNo} drives on from where the robot stands",
                    robot.Code, actorName ?? "a technician", job.JobNo);
            }
        }
        finally
        {
            AreaGate.Release();
        }

        await RecordTrafficDecisionAsync(robotId, "manual-rescue-end", $"by={actorName}:resumed={resumed}", cancellationToken);
        return state is not null || resumed;
    }

    /// <summary>The robot's open MOVE (EXECUTING, WAITING or READY) of a RUNNING or RECOVERY_REQUIRED Job, if any.</summary>
    private async Task<(Guid JobId, Guid StepId)?> OpenStepOfAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var steps = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE
                        && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING || s.Status == JobStepStatus.READY)
                        && (s.JobTask.Job.Status == JobStatus.RUNNING || s.JobTask.Job.Status == JobStatus.RECOVERY_REQUIRED))
            .Select(s => new { s.Id, s.JobTask.JobId, s.ResolvedInputs })
            .ToListAsync(cancellationToken);
        var step = steps.FirstOrDefault(s => s.ResolvedInputs.TryGetValue("robotId", out var r)
                                             && r.ValueKind == JsonValueKind.String && r.GetGuid() == robotId);
        return step is null ? null : (step.JobId, step.Id);
    }
}

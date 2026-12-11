using System.Collections.Concurrent;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// N1: the battery runs low during a trip. A robot gets work only above its dispatch minimum (Fleet:Battery), but a long
/// trip or a worn battery can still drain it on the way. Two levels (Fleet:Battery):
/// <list type="bullet">
/// <item>LOW (&lt;= LowPercent): the robot finishes the trip it is on (cargo stays with one robot, no hand-over), takes no
/// new work, and RobotCare sends it to a free charger once it is idle. The Administrators are told once per trip.</item>
/// <item>CRITICAL (&lt;= CriticalPercent for <see cref="BatteryCriticalHoldSeconds"/>, so a voltage dip under load does not
/// count): it must not drive on and die in a corridor. Nothing on board: the trip is stopped and goes back to the queue
/// for another robot; this one is let go and RobotCare sends it to charge. Cargo on board: the trip is stopped and a
/// payload recovery is opened (fault BATTERY_CRITICAL), the usual hand-over to a second robot; it goes first in the
/// queue like every recovery. A robot is never sent to charge with cargo on board.</item>
/// </list>
/// </summary>
public sealed partial class JobExecutionEngine
{
    public const string BatteryCriticalCode = "BATTERY_CRITICAL";

    /// <summary>A critical reading must last this long (a dip under load is not an empty battery).</summary>
    public const double BatteryCriticalHoldSeconds = 20;

    private static readonly ConcurrentDictionary<Guid, DateTimeOffset> CriticalBatterySince = new();

    /// <returns>How many trips were stopped because of a critical battery.</returns>
    /// <param name="criticalHoldSeconds">How long a critical reading must last (tests: 0); default <see cref="BatteryCriticalHoldSeconds"/>.</param>
    public async Task<int> HandleLowBatteryRobotsAsync(CancellationToken cancellationToken = default, double? criticalHoldSeconds = null)
    {
        if (batteryOptions?.Value is not { } battery)
        {
            return 0;
        }

        var now = DateTimeOffset.UtcNow;
        var rows = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt == null)
            .Select(a => new { a.JobId, a.RobotId })
            .ToListAsync(cancellationToken);
        var handled = 0;
        foreach (var row in rows)
        {
            var robot = await fleet.GetRobotAsync(row.RobotId, cancellationToken);
            if (robot is not { IsOnline: true, BatteryPercent: { } percent, BatteryMeasuredAt: { } measured }
                || (now - measured).TotalSeconds > battery.StaleSeconds)
            {
                CriticalBatterySince.TryRemove(row.RobotId, out _);
                continue;
            }

            var job = await db.Jobs.AsNoTracking()
                .Where(j => j.Id == row.JobId)
                .Select(j => new
                {
                    j.Id, j.JobNo, j.Status,
                    Carries = j.JobContainers.Any(),
                    OnBoard = j.JobContainers.Count(c => c.Status == JobContainerStatus.ONBOARD)
                })
                .FirstOrDefaultAsync(cancellationToken);
            // Only transport trips: a robot's own trips (to park, to the charger) are what it needs to get charged.
            if (job is null || !job.Carries || job.Status != JobStatus.RUNNING)
            {
                continue;
            }

            if (percent > battery.CriticalPercent)
            {
                CriticalBatterySince.TryRemove(robot.Id, out _);
                if (percent <= battery.LowPercent && issueReporter is not null)
                {
                    await issueReporter.ReportAsync(new SystemIssueDraft($"battery-low:{job.Id}:{robot.Id}", job.Id, job.JobNo, null, robot.Id, null,
                        $"Robot {robot.Code} is at {percent:F0} % battery during job {job.JobNo}. It finishes this trip, takes no new work "
                        + "and goes to a free charger afterwards (someone has to plug it in)."), cancellationToken);
                }

                continue;
            }

            var since = CriticalBatterySince.GetOrAdd(robot.Id, now);
            if ((now - since).TotalSeconds < (criticalHoldSeconds ?? BatteryCriticalHoldSeconds))
            {
                continue;
            }

            try
            {
                if (await StopTripForBatteryAsync(job.Id, robot, percent, job.OnBoard > 0, cancellationToken))
                {
                    handled++;
                    CriticalBatterySince.TryRemove(robot.Id, out _);
                }
            }
            catch (AppException ex)
            {
                logger.LogWarning("Job {JobNo}: robot {Robot} battery critical, trip not stopped: {Code}", job.JobNo, robot.Code, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        return handled;
    }

    private async Task<bool> StopTripForBatteryAsync(Guid jobId, RobotSnapshot robot, decimal percent, bool cargo, CancellationToken cancellationToken)
    {
        var message = $"Robot {robot.Code} battery is critical ({percent:F0} %): it must not drive on.";
        await DispatchGate.WaitAsync(cancellationToken);
        try
        {
            await using (var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken))
            {
                var job = await LoadJobAsync(jobId, cancellationToken);
                if (job.Status != JobStatus.RUNNING || AssignedRobot(job) != robot.Id)
                {
                    return false;
                }

                var workflowSteps = await db.WorkflowSteps.AsNoTracking()
                    .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                    .ToDictionaryAsync(s => s.Id, cancellationToken);
                var now = DateTimeOffset.UtcNow;
                foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
                {
                    ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
                }

                await fleet.StopRobotAsync(robot.Id, "PAUSE", message, cancellationToken);
                job.Status = JobStatus.PAUSED;
                job.FailureCode = BatteryCriticalCode;
                job.FailureMessage = message;
                _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robot.Id, job.FailureCode));
                await SaveAndPublishAsync(cancellationToken, transaction);
            }

            if (!cargo)
            {
                // Nothing on board: another robot takes the trip; this one is let go so it can drive to a charger.
                var job = await LoadJobAsync(jobId, cancellationToken);
                await fleet.ResumeRobotAsync(robot.Id, CancellationToken.None);
                await RequeueJobAsync(job, $"{BatteryCriticalCode}: robot {robot.Code} at {percent:F0} % went to charge; waiting for another robot.",
                    robot.Id, cancellationToken);
                if (issueReporter is not null)
                {
                    await issueReporter.ReportAsync(new SystemIssueDraft($"battery-critical:{jobId}:{robot.Id}", jobId, job.JobNo, null, robot.Id, null,
                        $"{message} Nothing was on board: job {job.JobNo} went back to the queue for another robot, and {robot.Code} "
                        + "goes to a free charger (someone has to plug it in).", High: true), cancellationToken);
                }

                logger.LogWarning("Job {JobNo}: {Message} Trip back in the queue", job.JobNo, message);
                return true;
            }
        }
        finally
        {
            DispatchGate.Release();
        }

        // Cargo on board: never driven to a charger with it. The usual payload recovery hands it to a second robot.
        await RequestRecoveryAsync(jobId, $"{message} The cargo goes on with a second robot.", cancellationToken);
        logger.LogWarning("Job {JobId}: {Message} Payload recovery opened", jobId, message);
        return true;
    }
}

using System.Collections.Concurrent;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// A robot that reports a fault (ROBOT_DRIVE_FAULT: a broken drive, Fault Injection Lab PR-01) while it has no command
/// running: it waits for a zone, stands at a stop for a person, or is between two MOVEs. A running NAVIGATE fails by
/// itself and <see cref="FailJobAsync"/> handles it; without one nothing failed, so the Job stayed RUNNING until its next
/// MOVE was refused (lab 2026-12-16: PR-01 on a robot waiting for a zone opened no recovery). Once the fault lasts
/// <see cref="RobotFaultHoldSeconds"/> the trip is stopped here as if its MOVE had failed:
/// <list type="bullet">
/// <item>cargo on board: the robot is held and a payload recovery is opened with the robot's fault as the case's fault;</item>
/// <item>nothing on board: the trip goes back to the queue for another robot (dispatch does not choose a faulted robot).
/// When the robot stood at a pickup waiting for its load to be confirmed, a container may already be on it without a
/// scan: it stays held until a person has looked and released it.</item>
/// </list>
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>A fault must last this long before the trip is stopped (a running NAVIGATE fails sooner by itself).</summary>
    public const double RobotFaultHoldSeconds = 5;

    private static readonly ConcurrentDictionary<Guid, DateTimeOffset> RobotFaultSince = new();

    /// <returns>How many trips were stopped because their robot reported a fault.</returns>
    /// <param name="holdSeconds">How long the fault must last (tests: 0); default <see cref="RobotFaultHoldSeconds"/>.</param>
    public async Task<int> HandleFaultedRobotsAsync(CancellationToken cancellationToken = default, double? holdSeconds = null)
    {
        var now = DateTimeOffset.UtcNow;
        var rows = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt == null)
            .Select(a => new { a.JobId, a.RobotId })
            .ToListAsync(cancellationToken);
        var handled = 0;
        foreach (var row in rows)
        {
            var robot = await fleet.GetRobotAsync(row.RobotId, cancellationToken);
            if (robot is not { IsOnline: true, ErrorCode: { Length: > 0 } })
            {
                RobotFaultSince.TryRemove(row.RobotId, out _);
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
            // Transport trips only (a robot's own trip to park or charge carries nothing and waits for it to be repaired);
            // a Job already stopped (FailJobAsync, a person, a recovery) is someone else's.
            if (job is null || !job.Carries || job.Status != JobStatus.RUNNING)
            {
                continue;
            }

            var since = RobotFaultSince.GetOrAdd(robot.Id, now);
            if ((now - since).TotalSeconds < (holdSeconds ?? RobotFaultHoldSeconds))
            {
                continue;
            }

            try
            {
                if (await StopTripForRobotFaultAsync(job.Id, robot, robot.ErrorCode!, job.OnBoard > 0, cancellationToken))
                {
                    handled++;
                    RobotFaultSince.TryRemove(robot.Id, out _);
                }
            }
            catch (AppException ex)
            {
                logger.LogWarning("Job {JobNo}: robot {Robot} reports {Fault}, trip not stopped: {Code}", job.JobNo, robot.Code, robot.ErrorCode, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        return handled;
    }

    private async Task<bool> StopTripForRobotFaultAsync(Guid jobId, RobotSnapshot robot, string fault, bool cargo, CancellationToken cancellationToken)
    {
        var message = $"Robot {robot.Code} reports {fault} while it had no command running: it cannot drive on.";
        var loadUnconfirmed = false;
        string jobNo;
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

                jobNo = job.JobNo;
                var workflowSteps = await db.WorkflowSteps.AsNoTracking()
                    .Where(s => s.WorkflowTask.WorkflowId == job.WorkflowId)
                    .ToDictionaryAsync(s => s.Id, cancellationToken);
                loadUnconfirmed = !cargo && PickupLoadPending(job, workflowSteps);
                var now = DateTimeOffset.UtcNow;
                foreach (var (task, step) in OrderedSteps(job).Where(x => x.Step.StepType == StepType.MOVE && x.Step.Status == JobStepStatus.EXECUTING))
                {
                    ReopenStep(job, task, step, workflowSteps[step.WorkflowStepId].StepKey, now);
                }

                await fleet.StopRobotAsync(robot.Id, "PAUSE", message, cancellationToken);
                job.Status = JobStatus.PAUSED;
                job.FailureCode = fault.Length <= 100 ? fault : fault[..100];
                job.FailureMessage = message;
                _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), robot.Id, job.FailureCode));
                await SaveAndPublishAsync(cancellationToken, transaction);
            }

            if (!cargo)
            {
                var job = await LoadJobAsync(jobId, cancellationToken);
                // A container put on it at the pickup but not scanned yet would leave with it once it is repaired: it
                // stays held until a person has looked. Otherwise let go (its fault keeps it still and out of dispatch).
                if (!loadUnconfirmed)
                {
                    await fleet.ResumeRobotAsync(robot.Id, CancellationToken.None);
                }

                await RequeueJobAsync(job, $"{fault}: robot {robot.Code} broke down; waiting for another robot.", robot.Id, cancellationToken);
                if (issueReporter is not null)
                {
                    await issueReporter.ReportAsync(new SystemIssueDraft($"robot-fault:{jobId}:{robot.Id}", jobId, job.JobNo, null, robot.Id, null,
                        $"{message} Nothing was on board: job {job.JobNo} went back to the queue for another robot. "
                        + (loadUnconfirmed
                            ? $"{robot.Code} stood at the pickup waiting for its load to be confirmed: if a container was put on it, "
                              + "put it back where it was picked from (nothing was moved in stock), then release the robot (STOP → Release). "
                            : string.Empty)
                        + $"Repair {robot.Code} before it takes work again.", High: true), cancellationToken);
                }

                logger.LogWarning("Job {JobNo}: {Message} Trip back in the queue", job.JobNo, message);
                return true;
            }
        }
        finally
        {
            DispatchGate.Release();
        }

        // Cargo on board: the usual payload recovery hands it to a second robot (its fault stays the case's fault).
        await RequestRecoveryAsync(jobId, $"{message} The cargo goes on with a second robot.", cancellationToken);
        logger.LogWarning("Job {JobNo}: {Message} Payload recovery opened", jobNo, message);
        return true;
    }

    /// <summary>
    /// The robot stands at a pickup and the load confirmation there is still open: a container may be on it already
    /// (people put it on, then scan), and the system does not know.
    /// </summary>
    private static bool PickupLoadPending(Job job, IReadOnlyDictionary<Guid, WorkflowStep> workflowSteps) =>
        job.JobContainers.Any(c => c.Status == JobContainerStatus.ASSIGNED)
        && OrderedSteps(job).Any(x => x.Step.Status == JobStepStatus.WAITING
            && workflowSteps.TryGetValue(x.Step.WorkflowStepId, out var ws)
            && ws.Config.OperationCode == nameof(HumanActionCode.PICKUP_CONFIRM));
}

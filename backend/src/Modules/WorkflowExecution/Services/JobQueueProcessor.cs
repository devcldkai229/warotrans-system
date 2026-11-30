using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Services;

/// <param name="ReservedRobotId">A person named this robot: the Job waits for it (null: the system chooses).</param>
public sealed record QueuedJobDto(
    Guid JobId,
    string JobNo,
    int Position,
    int Priority,
    DateTimeOffset? DeadlineAt,
    DateTimeOffset QueuedAt,
    double Score,
    string? BlockingReason,
    Guid? ReservedRobotId = null);

/// <summary>
/// FL-07: starts queued Jobs on free robots through the dispatcher (<see cref="DispatchPlanner"/>), and writes down why
/// the others could not go. WH-08: when a started request's running Job has ended, its next Job joins the queue. A
/// request nobody started never moves by itself.
/// </summary>
public sealed class JobQueueProcessor(
    WorkflowExecutionDbContext db,
    JobExecutionEngine engine,
    IOptions<JobQueueOptions> options,
    DispatchPlanner planner)
{

    /// <summary>
    /// The waiting trips (CREATED Jobs) of every request that is already running: once one trip of a request was
    /// queued or started, all its other trips join the queue. Free robots then take them in queue order, so two robots
    /// carry two trips at once, and one robot takes the next trip as soon as it has delivered the last one.
    /// Trips come in ProvisioningKey (trip) order.
    /// </summary>
    public static async Task<IReadOnlyList<Guid>> FindWaitingTripsOfStartedRequestsAsync(WorkflowExecutionDbContext db, CancellationToken cancellationToken)
    {
        var requests = await db.JobContainers.AsNoTracking()
            .Where(c => c.Job.Status == JobStatus.CREATED)
            .Select(c => c.TransportRequestId)
            .Distinct()
            .ToListAsync(cancellationToken);
        if (requests.Count == 0)
        {
            return [];
        }

        var jobs = await db.JobContainers.AsNoTracking()
            .Where(c => requests.Contains(c.TransportRequestId))
            .Select(c => new { c.TransportRequestId, c.Job.Id, c.Job.Status, c.Job.StartedAt, c.Job.ProvisioningKey })
            .Distinct()
            .ToListAsync(cancellationToken);

        var next = new List<Guid>();
        foreach (var request in jobs.GroupBy(j => j.TransportRequestId))
        {
            var waiting = request.Where(j => j.Status == JobStatus.CREATED).ToList();
            var others = request.Where(j => j.Status != JobStatus.CREATED).ToList();
            var running = others.Any(j => j.StartedAt is not null || j.Status == JobStatus.QUEUED);
            if (waiting.Count > 0 && running)
            {
                next.AddRange(waiting.OrderBy(j => j.ProvisioningKey, StringComparer.Ordinal).Select(j => j.Id));
            }
        }

        return next.Distinct().ToList();
    }

    public async Task<IReadOnlyList<QueuedJobDto>> ListAsync(DateTimeOffset now, CancellationToken cancellationToken)
    {
        var rows = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.QUEUED)
            .Select(j => new { j.Id, j.JobNo, j.Priority, j.DeadlineAt, j.QueuedAt, j.CreatedAt, j.BlockingReason, j.ReservedRobotId })
            .ToListAsync(cancellationToken);

        return rows
            .Select(j => (Job: j, QueuedAt: j.QueuedAt ?? j.CreatedAt))
            .Select(x => (x.Job, x.QueuedAt, Score: JobQueuePolicy.Score(x.Job.Priority, x.Job.DeadlineAt, x.QueuedAt, now, options.Value)))
            .OrderByDescending(x => x.Score)
            .ThenBy(x => x.QueuedAt)
            .ThenBy(x => x.Job.JobNo, StringComparer.Ordinal)
            .Select((x, index) => new QueuedJobDto(
                x.Job.Id, x.Job.JobNo, index + 1, x.Job.Priority, x.Job.DeadlineAt, x.QueuedAt, Math.Round(x.Score, 1), x.Job.BlockingReason,
                x.Job.ReservedRobotId))
            .ToList();
    }

    /// <returns>How many Jobs started.</returns>
    public async Task<int> TickAsync(CancellationToken cancellationToken = default)
    {
        // Trips whose robot was lost with nothing on board come back first, so a free robot can take them this tick.
        if (await engine.RequeueTripsOfLostRobotsAsync(cancellationToken) > 0)
        {
            db.ChangeTracker.Clear();
        }

        foreach (var next in await FindWaitingTripsOfStartedRequestsAsync(db, cancellationToken))
        {
            await engine.EnqueueAsync(next, cancellationToken);
            db.ChangeTracker.Clear();
        }

        // Queued Jobs and recoveries waiting for their second robot: one dispatcher decides who takes what.
        return await planner.RunAsync(cancellationToken);
    }
}

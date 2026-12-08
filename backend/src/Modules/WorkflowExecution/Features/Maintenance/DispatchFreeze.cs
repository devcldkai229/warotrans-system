using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Features.Maintenance;

/// <summary>
/// <see cref="IDispatchFreeze"/>: the database row is the truth; this singleton caches it (one Host, design §6) and
/// re-reads it every few seconds so a change made directly in the database is still seen.
/// </summary>
internal sealed class DispatchFreeze(IServiceScopeFactory scopes, TimeProvider clock, ILogger<DispatchFreeze> logger) : IDispatchFreeze
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(5);
    private readonly SemaphoreSlim _gate = new(1, 1);
    private DispatchFreezeState? _cached;
    private DateTimeOffset _readAt;

    public async Task<DispatchFreezeState> GetAsync(CancellationToken cancellationToken = default)
    {
        if (_cached is { } fresh && clock.GetUtcNow() - _readAt < CacheFor)
        {
            return fresh;
        }

        await _gate.WaitAsync(cancellationToken);
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<WorkflowExecutionDbContext>();
            var row = await db.DispatchFreezes.AsNoTracking()
                .SingleOrDefaultAsync(x => x.Id == DispatchFreezeRecord.SingletonId, cancellationToken);
            _cached = row is null ? new DispatchFreezeState(false, null, null, null) : new DispatchFreezeState(row.Frozen, row.Reason, row.SetBy, row.SetAt);
            _readAt = clock.GetUtcNow();
            return _cached;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<bool> IsFrozenAsync(CancellationToken cancellationToken = default) =>
        (await GetAsync(cancellationToken)).Frozen;

    public async Task<DispatchFreezeState> SetAsync(bool frozen, string? reason, string setBy, CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<WorkflowExecutionDbContext>();
            var row = await db.DispatchFreezes.SingleOrDefaultAsync(x => x.Id == DispatchFreezeRecord.SingletonId, cancellationToken);
            if (row is null)
            {
                row = new DispatchFreezeRecord();
                db.DispatchFreezes.Add(row);
            }

            row.Frozen = frozen;
            row.Reason = reason is null ? null : reason[..Math.Min(reason.Length, 500)];
            row.SetBy = setBy[..Math.Min(setBy.Length, 200)];
            row.SetAt = clock.GetUtcNow();
            await db.SaveChangesAsync(cancellationToken);
            _cached = new DispatchFreezeState(row.Frozen, row.Reason, row.SetBy, row.SetAt);
            _readAt = clock.GetUtcNow();
            logger.LogWarning("Dispatch {State} by {SetBy}: {Reason}", frozen ? "FROZEN" : "unfrozen", row.SetBy, row.Reason);
            return _cached;
        }
        finally
        {
            _gate.Release();
        }
    }
}

/// <summary><see cref="IWorkSafetySummary"/> from the Job tables.</summary>
internal sealed class WorkSafetySummaryQuery(WorkflowExecutionDbContext db, WaroTrans.Fleet.Contracts.IFleetModule fleet) : IWorkSafetySummary
{
    private static readonly WaroTrans.WorkflowExecution.Enums.JobStatus[] Moving =
    [
        WaroTrans.WorkflowExecution.Enums.JobStatus.ASSIGNED,
        WaroTrans.WorkflowExecution.Enums.JobStatus.RUNNING,
        WaroTrans.WorkflowExecution.Enums.JobStatus.PAUSED,
        WaroTrans.WorkflowExecution.Enums.JobStatus.REASSIGNING,
        WaroTrans.WorkflowExecution.Enums.JobStatus.RECOVERY_REQUIRED,
    ];

    public async Task<WorkSafetySummary> GetAsync(CancellationToken cancellationToken = default)
    {
        var active = await db.Jobs.AsNoTracking()
            .Where(j => Moving.Contains(j.Status))
            .Select(j => new
            {
                j.Id,
                j.JobNo,
                j.Status,
                Onboard = j.JobContainers.Count(c => c.Status == WaroTrans.WorkflowExecution.Enums.JobContainerStatus.ONBOARD),
                Robots = db.JobRobotAssignments.Where(a => a.JobId == j.Id && a.EndedAt == null).Select(a => a.RobotId).ToList()
            })
            .ToListAsync(cancellationToken);
        var queued = await db.Jobs.AsNoTracking().CountAsync(
            j => j.Status == WaroTrans.WorkflowExecution.Enums.JobStatus.QUEUED || j.Status == WaroTrans.WorkflowExecution.Enums.JobStatus.CREATED,
            cancellationToken);
        var onboard = await db.JobContainers.AsNoTracking().CountAsync(
            c => c.Status == WaroTrans.WorkflowExecution.Enums.JobContainerStatus.ONBOARD, cancellationToken);
        var openCases = await db.JobRecoveryCases.AsNoTracking().CountAsync(c => c.ResolvedAt == null, cancellationToken);

        var codes = new Dictionary<Guid, string>();
        var jobs = new List<ActiveJobSummary>();
        foreach (var j in active)
        {
            var names = new List<string>();
            foreach (var id in j.Robots)
            {
                if (!codes.TryGetValue(id, out var code))
                {
                    code = (await fleet.GetRobotAsync(id, cancellationToken))?.Code ?? id.ToString();
                    codes[id] = code;
                }

                names.Add(code);
            }

            jobs.Add(new ActiveJobSummary(j.JobNo, j.Status.ToString(), names, j.Onboard));
        }

        return new WorkSafetySummary(jobs, queued, onboard, openCases);
    }
}

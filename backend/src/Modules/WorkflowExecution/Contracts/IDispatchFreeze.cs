namespace WaroTrans.WorkflowExecution.Contracts;

/// <summary>
/// Maintenance freeze (design §11.2 deploy guard): while frozen, no new Transport Request or Job is created or started
/// and the dispatcher assigns no robot; trips already running go on to their end. Stored in the database, so a Host
/// restarted during a deploy comes back frozen until an operator lifts it after verification.
/// RobotCare moves (park, charge; never cargo) still run: they bring idle robots to a safe place.
/// </summary>
public interface IDispatchFreeze
{
    Task<DispatchFreezeState> GetAsync(CancellationToken cancellationToken = default);

    Task<bool> IsFrozenAsync(CancellationToken cancellationToken = default);

    Task<DispatchFreezeState> SetAsync(bool frozen, string? reason, string setBy, CancellationToken cancellationToken = default);
}

public sealed record DispatchFreezeState(bool Frozen, string? Reason, string? SetBy, DateTimeOffset? SetAt);

/// <summary>What still moves or still holds cargo: everything a deploy or a runtime stop must wait for.</summary>
public interface IWorkSafetySummary
{
    Task<WorkSafetySummary> GetAsync(CancellationToken cancellationToken = default);
}

public sealed record ActiveJobSummary(string JobNo, string Status, IReadOnlyList<string> RobotCodes, int OnboardContainers);

public sealed record WorkSafetySummary(
    IReadOnlyList<ActiveJobSummary> ActiveJobs,
    int QueuedJobs,
    int OnboardContainers,
    int OpenRecoveryCases);

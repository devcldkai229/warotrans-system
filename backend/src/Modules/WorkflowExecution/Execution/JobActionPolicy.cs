using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// BOTH-04: the one place that says which operator actions a Job allows in its current state. The engine's guards
/// and the <c>availableActions</c> of the Job DTO both read it, so the button a client shows and the answer the
/// endpoint gives cannot drift apart.
/// </summary>
public static class JobActionPolicy
{
    public const string Start = "START";
    public const string Pause = "PAUSE";
    public const string Resume = "RESUME";
    public const string Cancel = "CANCEL";

    /// <summary>A paused Job with nothing on board goes to another robot (the system's choice, or a named one).</summary>
    public const string Reassign = "REASSIGN";

    public static readonly IReadOnlyList<string> All = [Start, Pause, Resume, Cancel, Reassign];

    /// <summary>Null when the state allows the action, otherwise the error code the endpoint answers with.</summary>
    public static string? StateReason(string action, JobStatus status) => action switch
    {
        Start => status is JobStatus.CREATED or JobStatus.QUEUED ? null : "job_not_startable",
        Pause => status == JobStatus.RUNNING ? null : "job_not_running",
        Resume => status is JobStatus.PAUSED or JobStatus.REASSIGNING ? null : "job_not_resumable",
        Cancel => status is JobStatus.COMPLETED or JobStatus.CANCELLED or JobStatus.FAILED ? "job_already_terminal" : null,
        Reassign => status is JobStatus.PAUSED or JobStatus.REASSIGNING ? null : "job_not_reassignable",
        _ => "unknown_action"
    };

    public static string PermissionOf(string action) => action switch
    {
        Pause => Permissions.JobPause,
        Cancel => Permissions.JobCancel,
        _ => Permissions.JobOperate
    };

    public static string? ResumeOwnershipReason(Job job, Guid? actor, bool isAdministrator) =>
        job.Status == JobStatus.PAUSED && job.FailureCode == JobExecutionEngine.OperatorPausedCode
        && !isAdministrator && (actor is null || actor != job.OperatorPausedBy)
            ? "job_pause_owner_required"
            : null;

    internal static string? PauseRobotScopeReason(RobotScope? scope, Guid? robotId) =>
        scope is { AllRobots: false } && (robotId is not { } assigned || !scope.Allows(assigned))
            ? "robot_out_of_scope"
            : null;

    public static IReadOnlyList<ActionAvailability> Evaluate(
        JobStatus status,
        Func<string, bool> can,
        string? pauseDenial = null,
        string? resumeDenial = null,
        string? reassignDenial = null) =>
        All.Select(action => ActionAvailability.Of(
            action,
            StateReason(action, status) ?? action switch
            {
                Pause => pauseDenial,
                Resume => resumeDenial,
                Reassign => reassignDenial,
                _ => null
            },
            can(PermissionOf(action)))).ToList();
}

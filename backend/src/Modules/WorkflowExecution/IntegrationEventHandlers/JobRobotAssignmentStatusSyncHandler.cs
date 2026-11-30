using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.IntegrationEventHandlers;

/// <summary>
/// Keeps Fleet's operational Robot.Status aligned with JobRobotAssignments:
/// EXECUTING while any Job is assigned (including standing at handover, PAUSED, or RECOVERY_REQUIRED),
/// and back to AVAILABLE once the robot holds no Job and has no in-flight command.
/// </summary>
public sealed class JobRobotAssignmentStatusSyncHandler(
    WorkflowExecutionDbContext db,
    IFleetModule fleet) : IIntegrationEventHandler<JobRobotAssignmentChanged>
{
    public async Task HandleAsync(JobRobotAssignmentChanged e, CancellationToken cancellationToken = default)
    {
        var hasAssignedJob = string.Equals(e.Phase, JobRobotAssignmentChanged.Opened, StringComparison.Ordinal)
            || await db.JobRobotAssignments.AsNoTracking()
                .AnyAsync(a => a.RobotId == e.RobotId && a.EndedAt == null, cancellationToken);

        await fleet.SyncRobotJobOccupancyAsync(e.RobotId, hasAssignedJob, cancellationToken);
    }
}

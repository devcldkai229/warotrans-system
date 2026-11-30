using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.Shared;

namespace WaroTrans.WorkflowExecution.Features.StartJob;

/// <summary>
/// Start a Job: on the robot a person names (a busy one is waited for: the Job joins the queue for it), or on the robot
/// the system chooses.
/// </summary>
public sealed class StartJobHandler(JobExecutionEngine engine, JobQueries queries, ICurrentUser? currentUser = null)
{
    public async Task<JobDetailDto> HandleAsync(Guid jobId, StartJobRequest request, CancellationToken cancellationToken)
    {
        await engine.StartAsync(jobId, request.RobotId, cancellationToken,
            new JobExecutionEngine.DispatchOverride(currentUser?.AccountId, null));
        return await queries.GetDetailAsync(jobId, cancellationToken);
    }
}

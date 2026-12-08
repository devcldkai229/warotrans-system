using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.WorkflowExecution.Features.JobQueue;

/// <summary>FL-07: let a Job go when a robot is free, and see what is waiting and why.</summary>
public static class JobQueueEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/job-queue", async (JobQueueProcessor queue, TimeProvider clock, CancellationToken cancellationToken) =>
                Results.Ok(new { items = await queue.ListAsync(clock.GetUtcNow(), cancellationToken) }))
            .RequireRoles(AppRoles.Everyone)
            .WithName("GetJobQueue")
            .WithSummary("Queued Jobs in the order they will go, and why each has not gone yet")
            .WithTags("Jobs");

        group.MapPost("/jobs/{id:guid}/enqueue", async (Guid id, JobExecutionEngine engine, JobQueries queries, CancellationToken cancellationToken) =>
            {
                await engine.EnqueueAsync(id, cancellationToken);
                return Results.Ok(await queries.GetDetailAsync(id, cancellationToken));
            })
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("job.enqueued", "JOB", "id")
            .AddEndpointFilter<WaroTrans.WorkflowExecution.Contracts.DispatchFreezeFilter>()
            .WithName("EnqueueJob")
            .WithSummary("Start this Job as soon as a robot is free")
            .WithTags("Jobs");

        group.MapPost("/jobs/{id:guid}/reassign", async (
                Guid id, ReassignJobRequest? request, JobExecutionEngine engine, JobQueries queries, ICurrentUser currentUser,
                StaffWarehouseScope warehouseScope, CancellationToken cancellationToken) =>
            {
                await warehouseScope.EnsureJobAccessAsync(id, currentUser, cancellationToken);
                await engine.ReassignAsync(id, request?.RobotId, currentUser.AccountId, cancellationToken,
                    isAdministrator: currentUser.Role == WaroTrans.BuildingBlocks.Authorization.AppRoles.Admin);
                return Results.Ok(await queries.GetDetailAsync(id, cancellationToken));
            })
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("job.reassigned", "JOB", "id")
            .WithName("ReassignJob")
            .WithSummary("A paused Job with nothing on board goes to another robot: the system chooses (no robotId), or the named one (waited for while busy)")
            .WithTags("Jobs");

        group.MapDelete("/jobs/{id:guid}/reservation", async (Guid id, JobExecutionEngine engine, JobQueries queries, CancellationToken cancellationToken) =>
            {
                await engine.ReleaseReservationAsync(id, cancellationToken);
                return Results.Ok(await queries.GetDetailAsync(id, cancellationToken));
            })
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("job.reservation_released", "JOB", "id")
            .WithName("ReleaseJobReservation")
            .WithSummary("The queued Job stops waiting for the robot a person named; the system chooses its robot again")
            .WithTags("Jobs");
    }
}

/// <param name="RobotId">The robot to give the Job to; null: the system chooses (never the robot it is taken from).</param>
public sealed record ReassignJobRequest(Guid? RobotId);

using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.WorkflowExecution.Features.HandoverStops;

public static class HandoverStopEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/handover-stops", async (bool? mine, HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                Results.Ok(new { items = await handler.ListAsync(mine == true, cancellationToken) }))
            .RequireRoles(AppRoles.AdminOrStaff)
            .WithName("ListHandoverStops");

        MapChange("claim", HandoverStopAction.Claim);
        MapChange("begin", HandoverStopAction.Begin);
        MapChange("release", HandoverStopAction.Release);
        MapChange("heartbeat", HandoverStopAction.Heartbeat);
        MapChange("extend", HandoverStopAction.Extend);

        group.MapGet("/handover-stops/work-zone", async (HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                Results.Ok(new { workZone = await handler.GetWorkZoneAsync(cancellationToken) }))
            .RequireRoles(AppRoles.AdminOrStaff).WithName("GetMyHandoverWorkZone");

        group.MapPut("/handover-stops/work-zone", async (SelectWorkZoneRequest request, HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                Results.Ok(new { workZone = await handler.SetWorkZoneAsync(request.ZoneId, cancellationToken) }))
            .RequireRoles(AppRoles.AdminOrStaff).WithName("SetMyHandoverWorkZone");

        group.MapPost("/jobs/{jobId:guid}/handover-stops/{id:guid}/confirm", async (
                Guid jobId, Guid id, ConfirmHandoverStopRequest request, HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                Results.Ok(await handler.ConfirmAsync(jobId, id, request, cancellationToken)))
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("job.handover_stop_confirm", "JOB_TASK", "id")
            .WithName("ConfirmHandoverStop");

        group.MapPost("/jobs/{jobId:guid}/handover-stops/{id:guid}/scans", async (
                Guid jobId, Guid id, ConfirmHandoverStopRequest request, HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                Results.Ok(await handler.RecordScansAsync(jobId, id, request, cancellationToken)))
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("job.handover_stop_scans", "JOB_TASK", "id")
            .WithName("RecordHandoverStopScans");

        void MapChange(string path, HandoverStopAction action)
        {
            var endpoint = group.MapPost($"/jobs/{{jobId:guid}}/handover-stops/{{id:guid}}/{path}", async (
                    Guid jobId, Guid id, HandoverStopVersionRequest request, HandoverStopsHandler handler, CancellationToken cancellationToken) =>
                    Results.Ok(await handler.ChangeAsync(jobId, id, request, action, cancellationToken)))
                .RequireRoles(AppRoles.AdminOrStaff)
                .WithName($"{action}HandoverStop");
            if (action != HandoverStopAction.Heartbeat)
                endpoint.Audited($"job.handover_stop_{path}", "JOB_TASK", "id");
        }
    }
}

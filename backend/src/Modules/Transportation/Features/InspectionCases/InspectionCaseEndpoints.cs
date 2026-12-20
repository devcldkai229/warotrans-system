using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.Transportation.Features.InspectionCases;

/// <summary>/api/transportation/inspection-cases: containers held at the quality inspection, from the report to the shelf or gate.</summary>
public static class InspectionCaseEndpoints
{
    public static void Map(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/inspection-cases", async (
                string? status, Guid? transportRequestId, Guid? containerId, Guid? issueId, int? take, int? skip,
                InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.ListAsync(status, transportRequestId, containerId, issueId, take ?? 50, skip ?? 0, cancellationToken)))
            .RequireRoles(AppRoles.Everyone)
            .WithName("ListInspectionCases")
            .WithSummary("Containers that failed the quality inspection")
            .WithDescription("`status`: OPEN (default, everything not CLOSED), ALL, or one status (AWAITING_REPORT, AWAITING_APPROVAL, CLEARED, MOVING, CLOSED). Staff see their warehouse.");

        endpoints.MapGet("/inspection-cases/{id:guid}", async (
                Guid id, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.GetAsync(id, cancellationToken)))
            .RequireRoles(AppRoles.Everyone)
            .WithName("GetInspectionCase");

        endpoints.MapPost("/inspection-cases/{id:guid}/report", async (
                Guid id, ReportInspectionCaseBody body, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.ReportAsync(id, body, cancellationToken)))
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("inspection_case.reported", "INSPECTION_CASE", "id")
            .WithName("ReportInspectionCase")
            .WithSummary("What was done with the goods")
            .WithDescription("Needs the container scanned, a photo of the problem and one of the goods after (photos go to the issue with ?stage=BEFORE|AFTER). SCRAP, LOST and RETURN_SUPPLIER wait for an Administrator unless one files them. 409 inspection_photo_before_missing, inspection_photo_after_missing.");

        endpoints.MapPost("/inspection-cases/{id:guid}/approve", async (
                Guid id, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.ApproveAsync(id, cancellationToken)))
            .RequireRoles(AppRoles.Admin)
            .Audited("inspection_case.approved", "INSPECTION_CASE", "id")
            .WithName("ApproveInspectionCase")
            .WithSummary("The goods leave the stock as reported");

        endpoints.MapPost("/inspection-cases/{id:guid}/reject", async (
                Guid id, RejectInspectionCaseBody body, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.RejectAsync(id, body.Reason, cancellationToken)))
            .RequireRoles(AppRoles.Admin)
            .Audited("inspection_case.rejected", "INSPECTION_CASE", "id")
            .WithName("RejectInspectionCase")
            .WithSummary("Send the report back with a reason");

        endpoints.MapPost("/inspection-cases/{id:guid}/hand-carry", async (
                Guid id, HandCarryInspectionCaseBody body, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.HandCarryAsync(id, body, cancellationToken)))
            .RequireRoles(AppRoles.AdminOrStaff)
            .Audited("inspection_case.hand_carried", "INSPECTION_CASE", "id")
            .WithName("HandCarryInspectionCase")
            .WithSummary("A person carried the container from the inspection point to a shelf");

        endpoints.MapPost("/inspection-cases/redeliver", async (
                RedeliverInspectionCasesBody body, InspectionCaseService service, CancellationToken cancellationToken) =>
            Results.Ok(await service.RedeliverAsync(body, cancellationToken)))
            .RequireRoles(AppRoles.AdminOrStaff)
            .WithName("RedeliverInspectionCases")
            .WithSummary("Ask for a robot at the inspection point")
            .WithDescription("A new Job of the same request fetches the containers there. destination ORIGINAL (the shelf or gate of the request) or SHELF with storageLocationId. After a cancel only SHELF.");
    }
}

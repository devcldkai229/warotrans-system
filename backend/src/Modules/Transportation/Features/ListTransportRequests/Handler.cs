using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Transportation.Features.Shared;
using WaroTrans.Transportation.Persistence;
using WaroTrans.Warehouse.Contracts;

namespace WaroTrans.Transportation.Features.ListTransportRequests;

public sealed class ListTransportRequestsHandler(
    TransportationDbContext dbContext,
    IWarehouseModule warehouseModule,
    INavigationModule navigationModule,
    ITransportRequestJobControl jobControl,
    ICurrentUser currentUser,
    IAccountNameLookup accounts)
{
    public async Task<ListTransportRequestsResponse> HandleAsync(
        ListTransportRequestsRequest request,
        CancellationToken cancellationToken = default)
    {
        var query = dbContext.TransportRequests
            .AsNoTracking()
            .Include(r => r.Details)
            .AsQueryable();

        if (request.WarehouseId is { } warehouseId)
        {
            query = query.Where(r => r.WarehouseId == warehouseId);
        }

        if (request.Status is { } status)
        {
            query = query.Where(r => r.Status == status);
        }

        if (request.Ids is { Count: > 0 } ids)
        {
            query = query.Where(r => ids.Contains(r.Id));
        }

        if (!string.IsNullOrWhiteSpace(request.Search))
        {
            var term = request.Search.Trim();
            // SRS 3.7.3.1: the search takes a request code or a container barcode.
            var containerIds = await warehouseModule.FindContainerIdsByBarcodeAsync(term, cancellationToken);
            query = query.Where(r => EF.Functions.ILike(r.RequestCode, $"%{term}%")
                || r.Details.Any(d => containerIds.Contains(d.ContainerId)));
        }

        var total = await query.CountAsync(cancellationToken);
        var requests = await query
            .OrderByDescending(r => r.SubmittedAt)
            .ThenBy(r => r.Id)
            .Skip(request.Skip)
            .Take(request.Take)
            .ToListAsync(cancellationToken);

        var lookups = await TransportRequestEnricher.LoadAsync(
            requests,
            warehouseModule,
            navigationModule,
            cancellationToken);

        var jobs = await jobControl.GetJobsAsync(requests.Select(r => r.Id).ToList(), cancellationToken);
        var names = await accounts.GetNamesAsync(requests.Select(r => r.RequestedBy).Distinct().ToList(), cancellationToken);

        // Payload recoveries come first in the dispatch queue (opened first, first): pin their requests above the list.
        var recoveries = await jobControl.GetOpenPayloadRecoveriesAsync(cancellationToken);
        var badgeOf = recoveries
            .GroupBy(r => r.TransportRequestId)
            .ToDictionary(g => g.Key, g => g.OrderBy(r => r.QueuePosition).First());
        var pinnedIds = badgeOf.Keys.ToList();
        var pinnedRequests = await dbContext.TransportRequests.AsNoTracking()
            .Where(r => pinnedIds.Contains(r.Id) && (request.WarehouseId == null || r.WarehouseId == request.WarehouseId))
            .Select(r => new { r.Id, r.RequestCode, r.Status })
            .ToListAsync(cancellationToken);
        var pinned = pinnedRequests
            .Select(r => new PinnedPayloadRecovery(r.Id, r.RequestCode, r.Status.ToString(), Badge(badgeOf[r.Id])))
            .OrderBy(p => p.Recovery.QueuePosition)
            .ThenBy(p => p.RequestCode, StringComparer.Ordinal)
            .ToList();

        var items = requests.Select(r => new TransportRequestListItemResponse(
            r.Id,
            r.RequestCode,
            r.Status.ToString(),
            r.WarehouseId,
            r.MapVersionId,
            r.WorkflowId,
            r.RequestedBy,
            r.Note,
            r.SubmittedAt,
            r.Details.Count,
            r.Details
                .OrderBy(d => d.SequenceNo)
                .Select(d =>
                {
                    lookups.Containers.TryGetValue(d.ContainerId, out var container);
                    lookups.Endpoints.TryGetValue(d.SourceEndpointId, out var source);
                    lookups.Endpoints.TryGetValue(d.DestinationEndpointId, out var destination);
                    return new TransportRequestListDetailSummary(
                        d.Id,
                        d.SequenceNo,
                        d.ContainerId,
                        container?.Barcode,
                        d.SourceEndpointId,
                        source?.Code,
                        d.DestinationEndpointId,
                        destination?.Code,
                        d.Status.ToString());
                })
                .ToList(),
            TransportRequestActionPolicy.Evaluate(r, jobs.GetValueOrDefault(r.Id) ?? [], currentUser.IsIn),
            names.GetValueOrDefault(r.RequestedBy),
            badgeOf.TryGetValue(r.Id, out var badge) ? Badge(badge) : null,
            jobs.GetValueOrDefault(r.Id)?.Count ?? 0))
            .ToList();

        return new ListTransportRequestsResponse(items, total, pinned);
    }

    internal static PayloadRecoveryBadge Badge(RequestPayloadRecovery r) =>
        new(r.JobId, r.JobNo, r.QueuePosition, r.OpenedAt, r.Phase, r.RescueRobotAssigned);
}

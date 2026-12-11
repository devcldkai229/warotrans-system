using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Transportation.Entities;
using WaroTrans.Transportation.Enums;
using WaroTrans.Transportation.Features.Shared;
using WaroTrans.Transportation.IntegrationEvents;
using WaroTrans.Transportation.Persistence;
using WaroTrans.Transportation.Services;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.Transportation.IntegrationEventHandlers;

/// <summary>
/// JobContainer lifecycle (WorkflowExecution) → TransportRequestDetail status (match by RequestId + ContainerId),
/// then the Request status is re-aggregated from its Details (rules/02 "Request status aggregation").
/// A handover (ONBOARD, DELIVERED) is also queued for Warehouse in the same transaction, so the Container's location and
/// InventoryStock follow it (WH-01) even if posting fails the first time.
/// </summary>
public sealed class JobContainerStatusChangedHandler(
    TransportationDbContext db,
    StockPostingProcessor postings,
    IIntegrationEventPublisher events,
    ILogger<JobContainerStatusChangedHandler> logger,
    Features.Cancellation.TransportCancellationService? cancellations = null) : IIntegrationEventHandler<JobContainerStatusChanged>
{
    public async Task HandleAsync(JobContainerStatusChanged integrationEvent, CancellationToken cancellationToken = default)
    {
        if (integrationEvent.Status == "CANCELLED" && integrationEvent.FailureCode == CancellationProgress.CancelHandedOverCode)
        {
            // Close the detail with the cancellation's stock posting so the container stays reserved in between.
            await RefreshCancellationAsync(integrationEvent.TransportRequestId, cancellationToken);
            return;
        }

        await using var transaction = await TransportRequestWriteLock.AcquireAsync(db, integrationEvent.TransportRequestId, cancellationToken);
        var request = await db.TransportRequests
            .Include(r => r.Details)
            .FirstOrDefaultAsync(r => r.Id == integrationEvent.TransportRequestId, cancellationToken);
        var detail = request?.Details.FirstOrDefault(d => d.ContainerId == integrationEvent.ContainerId);
        if (request is null || detail is null)
        {
            logger.LogWarning(
                "No TransportRequestDetail for request {RequestId} container {ContainerId}",
                integrationEvent.TransportRequestId,
                integrationEvent.ContainerId);
            return;
        }

        TransportRequestDetailStatus? mapped = integrationEvent.Status switch
        {
            "ASSIGNED" or "ONBOARD" => TransportRequestDetailStatus.IN_PROGRESS,
            "DELIVERED" => TransportRequestDetailStatus.COMPLETED,
            "FAILED" => TransportRequestDetailStatus.FAILED,
            "CANCELLED" => TransportRequestDetailStatus.CANCELLED,
            _ => null
        };
        var now = DateTimeOffset.UtcNow;

        // Before the early returns: ASSIGNED and ONBOARD both map to IN_PROGRESS, but only ONBOARD moves stock.
        var posting = await QueuePostingAsync(integrationEvent, detail, cancellationToken);

        // WH-04: a container waiting for recovery after a cancel only leaves that state when its Job ends it
        // (delivered, failed or cancelled), never by being picked up again.
        var detailChanges = mapped is not null
            && detail.Status != mapped
            && !TransportRequest.IsTerminal(detail.Status)
            && !(detail.Status == TransportRequestDetailStatus.CANCEL_PENDING_RECOVERY && mapped == TransportRequestDetailStatus.IN_PROGRESS);

        if (detailChanges)
        {
            detail.Status = mapped!.Value;
            detail.UpdatedAt = now;
            request.ApplyDetailProgress(now);
        }
        else if (posting is null)
        {
            return;
        }

        await db.SaveChangesAsync(cancellationToken);
        if (transaction is not null)
            await transaction.CommitAsync(cancellationToken);

        if (posting is not null)
        {
            await postings.PostNowAsync(posting, cancellationToken);
        }

        if (!detailChanges)
        {
            return;
        }

        logger.LogInformation(
            "TransportRequest {RequestCode}: container {ContainerId} → {DetailStatus}, request → {RequestStatus}",
            request.RequestCode,
            detail.ContainerId,
            detail.Status,
            request.Status);

        await events.PublishAsync(TransportRequestEvents.Progressed(request, detail), cancellationToken);
        await RefreshCancellationAsync(request.Id, cancellationToken);
    }

    /// <summary>TRN-03: a container of a request being cancelled moved (delivered, unloaded): the cancellation may be done.</summary>
    private async Task RefreshCancellationAsync(Guid requestId, CancellationToken cancellationToken)
    {
        if (cancellations is null)
        {
            return;
        }

        try
        {
            await cancellations.RefreshForRequestAsync(requestId, cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Never fail the handover that raised the event; the background refresh catches up.
            logger.LogWarning(ex, "Refreshing the cancellation of request {RequestId} failed", requestId);
        }
    }

    /// <returns>The new posting, or null when this event moves no stock or was queued before.</returns>
    private async Task<StockPosting?> QueuePostingAsync(
        JobContainerStatusChanged integrationEvent,
        TransportRequestDetail detail,
        CancellationToken cancellationToken)
    {
        StockPostingType? type = integrationEvent.Status switch
        {
            "ONBOARD" => StockPostingType.PICKUP,
            "DELIVERED" => StockPostingType.DELIVERY,
            _ => null
        };
        if (type is null)
        {
            return null;
        }

        var key = $"{integrationEvent.JobId:N}:{detail.ContainerId:N}:{type}";
        if (await db.StockPostings.AnyAsync(p => p.Key == key, cancellationToken))
        {
            return null;
        }

        // N7: the shelf the person scanned at the drop-off is where the container is (a full destination shelf: another
        // one, with the reason). The detail follows it, so the request and the stock show the same place.
        if (type == StockPostingType.DELIVERY && integrationEvent.PutawayStorageLocationId is { } putaway
            && (detail.DestinationStorageLocationId != putaway || detail.DestinationLevelNo != integrationEvent.PutawayLevelNo))
        {
            logger.LogWarning("Container {ContainerId}: put on shelf {Actual} level {Level} instead of {Planned} level {PlannedLevel} ({Reason})",
                detail.ContainerId, putaway, integrationEvent.PutawayLevelNo, detail.DestinationStorageLocationId, detail.DestinationLevelNo,
                integrationEvent.PutawayReason);
            detail.DestinationStorageLocationId = putaway;
            detail.DestinationLevelNo = integrationEvent.PutawayLevelNo;
            detail.UpdatedAt = DateTimeOffset.UtcNow;
        }

        var posting = new StockPosting
        {
            Id = Guid.NewGuid(),
            Key = key,
            Type = type.Value,
            ContainerId = detail.ContainerId,
            JobId = integrationEvent.JobId,
            TransportRequestId = detail.TransportRequestId,
            DestinationStorageLocationId = detail.DestinationStorageLocationId,
            DestinationLevelNo = detail.DestinationLevelNo,
            CreatedAt = integrationEvent.OccurredAt
        };
        db.StockPostings.Add(posting);
        return posting;
    }
}

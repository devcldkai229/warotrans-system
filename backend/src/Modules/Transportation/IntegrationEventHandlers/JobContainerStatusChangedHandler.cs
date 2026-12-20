using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Transportation.Entities;
using WaroTrans.Transportation.Enums;
using WaroTrans.Transportation.Features.InspectionCases;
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

        // A container held at the quality inspection keeps its line open; one carried on from there ends its case.
        InspectionCaseChange? inspection = null;
        if (!TransportRequest.IsTerminal(detail.Status))
        {
            inspection = await ApplyInspectionAsync(integrationEvent, request, detail, now, cancellationToken);
            mapped = inspection?.Detail ?? mapped;
        }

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
        else if (posting is null && inspection is not { Cases.Count: > 0 })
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

        if (!detailChanges && inspection is not { Cases.Count: > 0 })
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
        foreach (var (row, kind) in inspection?.Cases ?? [])
        {
            await events.PublishAsync(
                new InspectionCaseChanged(row.Id, kind, row.Status, request.Id, request.RequestCode, row.ContainerId, null, row.WarehouseId, null,
                    row.Defects, row.Disposition, row.ReportedBy, integrationEvent.Inspection?.ActorId, row.FailureNote),
                cancellationToken);
        }

        await RefreshCancellationAsync(request.Id, cancellationToken);
    }

    private sealed record InspectionCaseChange(
        TransportRequestDetailStatus Detail, IReadOnlyList<(InspectionCase Case, string Kind)> Cases);

    /// <summary>
    /// FAILED at the inspection opens a case and the line waits (INSPECTION_HOLD) instead of failing. A Job that carries a
    /// container on from the inspection ends its case: delivered where the request wanted it, or back on a shelf instead.
    /// When it was never loaded, the container waits at the inspection again.
    /// </summary>
    private async Task<InspectionCaseChange?> ApplyInspectionAsync(
        JobContainerStatusChanged e, TransportRequest request, TransportRequestDetail detail, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var open = await db.InspectionCases.FirstOrDefaultAsync(
            c => c.DetailId == detail.Id && c.Status != InspectionCaseStatuses.Closed, cancellationToken);
        // Only the trip that fetches it changes an open case (the Job id is written just after the Job is made).
        var moving = open is { Status: InspectionCaseStatuses.Moving } && (open.RedeliveryJobId is null || open.RedeliveryJobId == e.JobId) ? open : null;

        if (e.Status == "FAILED" && e.Inspection is { } failed)
        {
            // Told again: the case is there already, and its line goes on waiting.
            if ((open is not null && moving is null)
                || await db.InspectionCases.AnyAsync(c => c.JobId == e.JobId && c.ContainerId == e.ContainerId, cancellationToken))
                return new InspectionCaseChange(detail.Status, []);
            var cases = new List<(InspectionCase, string)>();
            if (moving is not null)
            {
                moving.Close(InspectionCaseOutcomes.FailedAgain, failed.ActorId, now);
                InspectionCaseService.HoldDetail(request, moving, now);
                cases.Add((moving, InspectionCaseEvents.Closed));
                // One open case per container: the closed one is written first.
                await db.SaveChangesAsync(cancellationToken);
            }

            var opened = InspectionCase.Open(detail, request.WarehouseId, e.JobId, failed.JobNo, failed.JobStepId, failed.StepKey, failed.RobotId,
                failed.EndpointId, failed.Defects, failed.Reason, failed.ActorId, now, moving);
            db.InspectionCases.Add(opened);
            cases.Add((opened, InspectionCaseEvents.Opened));
            return new InspectionCaseChange(TransportRequestDetailStatus.INSPECTION_HOLD, cases);
        }

        // It stands at the inspection: no other Job moves its line.
        if (moving is null) return open is null ? null : new InspectionCaseChange(detail.Status, []);
        switch (e.Status)
        {
            case "DELIVERED":
                var toShelf = detail.DestinationStorageLocationId is not null;
                // A shelf for an outbound, or any shelf after the request was cancelled, is not what the request asked for.
                var delivered = toShelf == moving.WasBoundForShelf
                    && !(request.Status == TransportRequestStatus.CANCELLING && moving.MoveRequestedAt > request.CancelRequestedAt);
                moving.Close(delivered ? InspectionCaseOutcomes.Delivered : InspectionCaseOutcomes.ReturnedToShelf, e.HandoverConfirmedBy, now);
                return new InspectionCaseChange(
                    delivered ? TransportRequestDetailStatus.COMPLETED : InspectionCaseService.NotDelivered(request),
                    [(moving, InspectionCaseEvents.Closed)]);

            case "CANCELLED" when !e.Loaded:
                moving.BackToCleared(now);
                InspectionCaseService.HoldDetail(request, moving, now);
                return new InspectionCaseChange(TransportRequestDetailStatus.INSPECTION_HOLD, [(moving, InspectionCaseEvents.TripCancelled)]);

            case "FAILED" or "CANCELLED":
                moving.Close(InspectionCaseOutcomes.TripEnded, null, now);
                return new InspectionCaseChange(
                    e.Status == "FAILED" ? TransportRequestDetailStatus.FAILED : TransportRequestDetailStatus.CANCELLED,
                    [(moving, InspectionCaseEvents.Closed)]);

            default:
                return null;
        }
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

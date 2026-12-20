using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Transportation.Entities;
using WaroTrans.Transportation.Enums;
using WaroTrans.Transportation.Features.Cancellation;
using WaroTrans.Transportation.Features.Shared;
using WaroTrans.Transportation.IntegrationEvents;
using WaroTrans.Transportation.Persistence;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Enums;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.Transportation.Features.InspectionCases;

/// <summary>
/// What people do with a container that failed the quality inspection. It is held at the inspection point until its report
/// (photos, what was done) is in; then a person carries it to a shelf, or a robot fetches it in a new Job of the same
/// request. Every step is safe to repeat: the Warehouse release, the issue and the Job are keyed, so an interrupted step is
/// finished by the next try or by <see cref="TickAsync"/>.
/// </summary>
public sealed class InspectionCaseService(
    TransportationDbContext db,
    INavigationModule navigation,
    IWarehouseModule warehouse,
    IContainerHolds holds,
    IIssueReporter issues,
    IInspectionIssues inspectionIssues,
    IJobBatchPlanner planner,
    IJobRuntimeProvisioner provisioner,
    ITransportRequestJobControl jobControl,
    IStaffOperatingWarehouse staffWarehouse,
    ICurrentUser currentUser,
    IAccountNameLookup accounts,
    IIntegrationEventPublisher events,
    TransportCancellationService cancellations,
    ILogger<InspectionCaseService> logger,
    IJobPlanLimitsQuery? planLimits = null,
    IOptions<InspectionCaseOptions>? options = null,
    TimeProvider? clock = null)
{
    public const int MaxTake = 200;

    /// <summary>An interrupted step is picked up by the tick only after this long, never under the request that runs it.</summary>
    private static readonly TimeSpan Settled = TimeSpan.FromSeconds(15);

    private DateTimeOffset Now => (clock ?? TimeProvider.System).GetUtcNow();

    // ------------------------------------------------------------------ read

    public async Task<ListInspectionCasesResponse> ListAsync(
        string? status, Guid? transportRequestId, Guid? containerId, Guid? issueId, int take, int skip, CancellationToken cancellationToken)
    {
        var wanted = string.IsNullOrWhiteSpace(status) ? "OPEN" : status.Trim().ToUpperInvariant();
        if (wanted is not ("OPEN" or "ALL") && !InspectionCaseStatuses.All.Contains(wanted))
            throw new DomainValidationException($"Unknown inspection case status '{status}'.", "inspection_case_status_invalid");

        var query = db.InspectionCases.AsNoTracking();
        if (wanted == "OPEN") query = query.Where(c => c.Status != InspectionCaseStatuses.Closed);
        else if (wanted != "ALL") query = query.Where(c => c.Status == wanted);
        if (transportRequestId is { } request) query = query.Where(c => c.TransportRequestId == request);
        if (containerId is { } container) query = query.Where(c => c.ContainerId == container);
        if (issueId is { } issue) query = query.Where(c => c.IssueId == issue);
        if (currentUser.IsStaff)
        {
            var mine = await staffWarehouse.GetOperatingWarehouseIdAsync(cancellationToken) ?? Guid.Empty;
            query = query.Where(c => c.WarehouseId == mine);
        }

        var total = await query.CountAsync(cancellationToken);
        // Open ones oldest first (the next to deal with); a history newest first.
        query = wanted == "OPEN"
            ? query.OrderBy(c => c.FailedAt).ThenBy(c => c.Id)
            : query.OrderByDescending(c => c.FailedAt).ThenBy(c => c.Id);
        var rows = await query.Skip(Math.Max(0, skip)).Take(Math.Clamp(take, 1, MaxTake)).ToListAsync(cancellationToken);
        return new ListInspectionCasesResponse(total, await BuildAsync(rows, cancellationToken));
    }

    public async Task<InspectionCaseDto> GetAsync(Guid id, CancellationToken cancellationToken)
    {
        var row = await FindAsync(id, cancellationToken);
        return (await BuildAsync([row], cancellationToken))[0];
    }

    // ------------------------------------------------------------------ report and approval

    public async Task<InspectionCaseDto> ReportAsync(Guid id, ReportInspectionCaseBody body, CancellationToken cancellationToken)
    {
        var actor = Actor();
        var disposition = (body.Disposition ?? string.Empty).Trim().ToUpperInvariant();
        var note = body.Note?.Trim();
        if (string.IsNullOrEmpty(note))
            throw new DomainValidationException("Say what was found and done.", "inspection_report_note_required");
        if (note.Length > 1000)
            throw new DomainValidationException("The note is longer than 1000 characters.", "inspection_report_note_too_long");

        var found = await FindAsync(id, cancellationToken);
        if (found.Status == InspectionCaseStatuses.AwaitingReport && found.IssueId is null)
        {
            await LinkIssueAsync(found.Id, cancellationToken);
            found = await FindAsync(id, cancellationToken);
        }

        var lost = disposition == ContainerHoldOutcomes.Lost;
        var hold = await holds.GetAsync(found.ContainerId, cancellationToken)
            ?? throw new NotFoundException("The container was not found.", "container_not_found");
        if (!lost) RequireBarcode(hold.Barcode, body.ScannedBarcode);
        if (disposition == ContainerHoldOutcomes.AdjustQuantity && found.Defects.Contains(ContainerProblemCodes.ContentsDamaged)
            && hold.ContentsQuantity is { } had && body.GoodQuantity is { } left && left >= had)
            throw new DomainValidationException(
                $"Enter the goods still good: less than the {had:0.###} the box holds.", "container_quantity_not_reduced");

        if (!lost)
        {
            var photos = found.IssueId is { } issue
                ? (await inspectionIssues.CountPhotosAsync([issue], cancellationToken)).GetValueOrDefault(issue)
                : null;
            if (photos is not { Before: > 0 })
                throw new ConflictException("Add a photo of the problem first.", "inspection_photo_before_missing");
            if (photos.After == 0)
                throw new ConflictException("Add a photo of the goods after they were dealt with.", "inspection_photo_after_missing");
        }

        await ChangeAsync(id, (row, _) =>
            row.Report(disposition, body.GoodQuantity, note, body.ScannedBarcode?.Trim(), actor, currentUser.IsAdmin, Now), cancellationToken);
        var reported = await FindAsync(id, cancellationToken);
        logger.LogInformation("Inspection case {CaseId}: container {Barcode} reported {Disposition} by {Actor}, now {Status}",
            id, hold.Barcode, disposition, currentUser.Username, reported.Status);

        if (reported.Status == InspectionCaseStatuses.AwaitingApproval)
            await PublishAsync(reported, InspectionCaseEvents.ApprovalNeeded, note, cancellationToken);
        else
            await SettleAsync(id, cancellationToken);
        return await GetAsync(id, cancellationToken);
    }

    public async Task<InspectionCaseDto> ApproveAsync(Guid id, CancellationToken cancellationToken)
    {
        var actor = Actor();
        await ChangeAsync(id, (row, _) => row.Approve(actor, Now), cancellationToken);
        await SettleAsync(id, cancellationToken);
        return await GetAsync(id, cancellationToken);
    }

    public async Task<InspectionCaseDto> RejectAsync(Guid id, string? reason, CancellationToken cancellationToken)
    {
        var actor = Actor();
        var why = reason?.Trim();
        if (string.IsNullOrEmpty(why)) throw new DomainValidationException("Give a reason.", "reason_required");
        if (why.Length > 500) why = why[..500];
        await ChangeAsync(id, (row, _) => row.Reject(actor, why, Now), cancellationToken);
        await PublishAsync(await FindAsync(id, cancellationToken), InspectionCaseEvents.Rejected, why, cancellationToken);
        return await GetAsync(id, cancellationToken);
    }

    /// <summary>
    /// The report is accepted: Warehouse lets the container go (or writes it off) and the issue is resolved. A container out
    /// of the stock ends its case and its line here; any other one waits to be carried on.
    /// </summary>
    private async Task SettleAsync(Guid id, CancellationToken cancellationToken)
    {
        var row = await FindAsync(id, cancellationToken, scoped: false);
        if (row.Status != InspectionCaseStatuses.Cleared || row.IssueResolvedAt is not null || row.Disposition is not { } disposition) return;
        if (row.IssueId is null)
        {
            await LinkIssueAsync(id, cancellationToken);
            row = await FindAsync(id, cancellationToken, scoped: false);
        }

        var issueId = row.IssueId!.Value;
        var by = row.ApprovalRequired ? row.DecidedBy : row.ReportedBy;
        await holds.ReleaseAsync(
            new ContainerReleaseRequest(row.ContainerId, issueId, disposition, row.GoodQuantity, by, row.ReportNote), cancellationToken);
        await inspectionIssues.ResolveAsync(
            issueId, disposition, $"Inspection report: {disposition}. {row.ReportNote}", by, cancellationToken);

        var gone = ContainerHoldOutcomes.RemovesFromStock(disposition);
        var request = await ChangeAsync(id, (c, r) =>
        {
            c.IssueResolvedAt = Now;
            if (!gone) return;
            c.Close(disposition, by, Now);
            CloseDetail(r, c, delivered: false);
        }, cancellationToken);
        row = await FindAsync(id, cancellationToken, scoped: false);
        await PublishAsync(row, gone ? InspectionCaseEvents.Closed : InspectionCaseEvents.Cleared, row.ReportNote, cancellationToken);
        if (gone) await PublishProgressAsync(request, row.ContainerId, cancellationToken);
    }

    // ------------------------------------------------------------------ the way on

    public async Task<InspectionCaseDto> HandCarryAsync(Guid id, HandCarryInspectionCaseBody body, CancellationToken cancellationToken)
    {
        var actor = Actor();
        var row = await FindAsync(id, cancellationToken);
        await EnsureReadyToLeaveAsync(row, cancellationToken);
        var level = body.LevelNo ?? 1;
        if (level < 1) throw new DomainValidationException("The shelf level starts at 1.", "level_invalid");
        var shelf = await ShelfAsync(body.StorageLocationId, row.WarehouseId, cancellationToken);
        var box = (await warehouse.GetContainersAsync([row.ContainerId], cancellationToken)).Single();
        RequireBarcode(box.Barcode, body.ScannedBarcode);

        // Stored there already: an earlier try was interrupted after Warehouse had it.
        if (box.CurrentStorageLocationId != shelf.Id || box.Status != ContainerStatus.STORED)
        {
            await warehouse.ReturnContainerToStorageAsync(
                row.ContainerId, shelf.Id, level,
                string.IsNullOrWhiteSpace(body.Note) ? "Carried by hand from the quality inspection." : body.Note.Trim(),
                actor, cancellationToken);
        }

        var request = await ChangeAsync(id, (c, r) =>
        {
            if (c.Status != InspectionCaseStatuses.Cleared)
                throw new ConflictException("This inspection case changed. Refresh it.", "inspection_case_state_changed");
            c.MoveRequestedBy = actor;
            c.MoveRequestedAt = Now;
            var detail = r.Details.First(d => d.Id == c.DetailId);
            detail.DestinationStorageLocationId = shelf.Id;
            detail.DestinationEndpointId = shelf.EndpointId;
            detail.DestinationLevelNo = level;
            var delivered = c.WasBoundForShelf && r.Status != TransportRequestStatus.CANCELLING;
            c.Close(delivered ? InspectionCaseOutcomes.Delivered : InspectionCaseOutcomes.ReturnedToShelf, actor, Now);
            CloseDetail(r, c, delivered);
        }, cancellationToken);
        logger.LogInformation("Inspection case {CaseId}: container {Barcode} carried by hand to {Shelf} level {Level}", id, box.Barcode, shelf.Code, level);
        await PublishAsync(await FindAsync(id, cancellationToken, scoped: false), InspectionCaseEvents.Closed, null, cancellationToken);
        await PublishProgressAsync(request, row.ContainerId, cancellationToken);
        return await GetAsync(id, cancellationToken);
    }

    public async Task<IReadOnlyList<InspectionCaseDto>> RedeliverAsync(RedeliverInspectionCasesBody body, CancellationToken cancellationToken)
    {
        var actor = Actor();
        var ids = (body.CaseIds ?? []).Distinct().ToList();
        if (ids.Count == 0) throw new DomainValidationException("Choose the containers for the robot.", "inspection_cases_required");
        var toShelf = (body.Destination ?? string.Empty).Trim().ToUpperInvariant() switch
        {
            RedeliveryDestinations.Original => false,
            RedeliveryDestinations.Shelf => true,
            _ => throw new DomainValidationException("The destination is ORIGINAL or SHELF.", "inspection_destination_invalid")
        };

        var rows = new List<InspectionCase>();
        foreach (var id in ids) rows.Add(await FindAsync(id, cancellationToken));
        if (rows.Select(r => r.TransportRequestId).Distinct().Count() > 1)
            throw new DomainValidationException("One trip carries containers of one request only.", "inspection_cases_other_request");
        foreach (var row in rows) await EnsureReadyToLeaveAsync(row, cancellationToken);

        StorageLocationSnapshot? shelf = null;
        if (toShelf)
        {
            shelf = await ShelfAsync(
                body.StorageLocationId ?? throw new DomainValidationException("Choose the shelf.", "storage_location_required"),
                rows[0].WarehouseId, cancellationToken);
            if (body.LevelNo is < 1) throw new DomainValidationException("The shelf level starts at 1.", "level_invalid");
        }

        // The trip runs on the map the robots drive now, whatever map the request was made on.
        var map = (await navigation.GetPublishedMapsAsync(cancellationToken)).FirstOrDefault(m => m.WarehouseId == rows[0].WarehouseId)
            ?? throw new ConflictException("Publish a map of this warehouse first.", "map_not_published");
        var places = new Dictionary<Guid, (Guid From, Guid To)>();
        foreach (var row in rows)
        {
            var from = await OnMapAsync(
                row.EndpointId ?? throw new ConflictException("The inspection point of this container is not known: carry it by hand.", "inspection_point_unknown"),
                map.Id, cancellationToken);
            var destination = shelf?.EndpointId
                ?? (row.OriginalStorageLocationId is { } planned
                    ? (await ShelfAsync(planned, row.WarehouseId, cancellationToken)).EndpointId
                    : row.OriginalEndpointId);
            places[row.Id] = (from, await OnMapAsync(destination, map.Id, cancellationToken));
        }

        var tripId = Guid.NewGuid();
        var requestId = rows[0].TransportRequestId;
        TransportRequestExecutionSnapshot snapshot;
        IReadOnlyList<JobBatchPlan> batches;
        db.ChangeTracker.Clear();
        await using (var transaction = await TransportRequestWriteLock.AcquireAsync(db, requestId, cancellationToken))
        {
            var request = await LoadRequestAsync(requestId, cancellationToken);
            if (request.Status == TransportRequestStatus.CANCELLING && !toShelf && rows.Any(r => !r.WasBoundForShelf))
                throw new ConflictException(
                    "The request was cancelled: its containers may only go back to a shelf.", "inspection_shelf_only_after_cancel");
            var cases = await db.InspectionCases.Where(c => ids.Contains(c.Id)).ToListAsync(cancellationToken);
            foreach (var c in cases)
            {
                var detail = request.Details.First(d => d.Id == c.DetailId);
                var (from, to) = places[c.Id];
                c.StartMoving(tripId, from, actor, Now);
                detail.DestinationStorageLocationId = shelf?.Id ?? c.OriginalStorageLocationId;
                detail.DestinationLevelNo = shelf is null ? c.OriginalLevelNo : body.LevelNo ?? 1;
                detail.DestinationEndpointId = to;
                detail.Status = TransportRequestDetailStatus.QUEUED;
                detail.UpdatedAt = Now;
            }

            snapshot = SnapshotOf(request, cases, map.Id);
            // Refused here (too heavy for every robot, ...) nothing is saved.
            batches = await PlanAsync(snapshot, tripId, cancellationToken);
            await SaveAsync(cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
        }

        try
        {
            await ProvisionTripAsync(tripId, snapshot, batches, cancellationToken);
        }
        catch (AppException)
        {
            // Nothing was provisioned (no published workflow ...): the containers still wait for someone.
            await UndoTripAsync(requestId, tripId, CancellationToken.None);
            throw;
        }

        db.ChangeTracker.Clear();
        var moved = await db.InspectionCases.AsNoTracking().Where(c => ids.Contains(c.Id)).OrderBy(c => c.FailedAt).ToListAsync(cancellationToken);
        logger.LogInformation("Request {RequestId}: {Count} container(s) leave the inspection by robot in Job(s) {Jobs}",
            requestId, moved.Count, string.Join(", ", moved.Select(c => c.RedeliveryJobNo).Distinct()));
        foreach (var c in moved) await PublishAsync(c, InspectionCaseEvents.Moving, null, cancellationToken);
        await PublishProgressAsync(await LoadRequestAsync(requestId, cancellationToken), null, cancellationToken);
        return await BuildAsync(moved, cancellationToken);
    }

    private async Task<IReadOnlyList<JobBatchPlan>> PlanAsync(TransportRequestExecutionSnapshot snapshot, Guid tripId, CancellationToken cancellationToken)
    {
        var limits = planLimits is null ? null : await planLimits.GetAsync(snapshot, cancellationToken);
        // Trips are numbered after the ones the request already has.
        var earlier = (await jobControl.GetJobsAsync([snapshot.TransportRequestId], cancellationToken))
            .GetValueOrDefault(snapshot.TransportRequestId)?.Count ?? 0;
        return planner.Plan(snapshot, limits)
            .Select((batch, index) => batch with
            {
                BatchKey = InspectionRedelivery.BatchKey(tripId, index + 1),
                SequenceNo = earlier + index + 1
            })
            .ToList();
    }

    private async Task ProvisionTripAsync(
        Guid tripId, TransportRequestExecutionSnapshot snapshot, IReadOnlyList<JobBatchPlan> batches, CancellationToken cancellationToken)
    {
        var provisioned = await provisioner.ProvisionInspectionRedeliveryAsync(snapshot, batches, cancellationToken);
        var jobOf = provisioned.Jobs.ToDictionary(j => j.BatchKey);
        db.ChangeTracker.Clear();
        await using var transaction = await TransportRequestWriteLock.AcquireAsync(db, snapshot.TransportRequestId, cancellationToken);
        var cases = await db.InspectionCases.Where(c => c.TripId == tripId).ToListAsync(cancellationToken);
        foreach (var batch in batches)
        {
            foreach (var c in cases.Where(c => batch.ContainerIds.Contains(c.ContainerId)))
            {
                c.RedeliveryJobId = jobOf[batch.BatchKey].JobId;
                c.RedeliveryJobNo = jobOf[batch.BatchKey].JobNo;
                c.UpdatedAt = Now;
                c.Version++;
            }
        }

        await SaveAsync(cancellationToken);
        if (transaction is not null) await transaction.CommitAsync(cancellationToken);
    }

    private async Task UndoTripAsync(Guid requestId, Guid tripId, CancellationToken cancellationToken)
    {
        db.ChangeTracker.Clear();
        await using var transaction = await TransportRequestWriteLock.AcquireAsync(db, requestId, cancellationToken);
        var request = await LoadRequestAsync(requestId, cancellationToken);
        foreach (var c in await db.InspectionCases.Where(c => c.TripId == tripId && c.RedeliveryJobId == null).ToListAsync(cancellationToken))
        {
            c.BackToCleared(Now);
            HoldDetail(request, c, Now);
        }

        request.ApplyDetailProgress(Now);
        await SaveAsync(cancellationToken);
        if (transaction is not null) await transaction.CommitAsync(cancellationToken);
    }

    /// <summary>The line waits at the inspection again, bound for where the request wanted it.</summary>
    internal static void HoldDetail(TransportRequest request, InspectionCase c, DateTimeOffset now)
    {
        var detail = request.Details.First(d => d.Id == c.DetailId);
        detail.Status = TransportRequestDetailStatus.INSPECTION_HOLD;
        detail.DestinationStorageLocationId = c.OriginalStorageLocationId;
        detail.DestinationEndpointId = c.OriginalEndpointId;
        detail.DestinationLevelNo = c.OriginalLevelNo;
        detail.UpdatedAt = now;
    }

    private static TransportRequestExecutionSnapshot SnapshotOf(TransportRequest request, IReadOnlyCollection<InspectionCase> cases, Guid mapVersionId) =>
        new(
            request.Id, request.WarehouseId, mapVersionId, request.WorkflowId, request.PlanSchemaVersion,
            request.WorkflowInputs ?? [],
            cases.Select(c => (Case: c, Detail: request.Details.First(d => d.Id == c.DetailId)))
                .OrderBy(x => x.Detail.SequenceNo)
                .Select(x => new TransportRequestDetailSnapshot(
                    x.Detail.Id, x.Detail.SequenceNo, x.Detail.ContainerId,
                    null, x.Case.EndpointId!.Value, null,
                    x.Detail.DestinationStorageLocationId, x.Detail.DestinationEndpointId, x.Detail.DestinationLevelNo))
                .ToList(),
            request.Priority,
            request.DeadlineAt);

    private async Task<Guid> OnMapAsync(Guid endpointId, Guid mapVersionId, CancellationToken cancellationToken)
    {
        var place = await navigation.ResolvePlaceOnMapAsync(endpointId, mapVersionId, cancellationToken);
        return place?.TargetId
            ?? throw new ConflictException(
                $"The published map has no place {place?.Code ?? endpointId.ToString()}: carry the container by hand.", "inspection_place_not_on_map");
    }

    // ------------------------------------------------------------------ background

    public async Task TickAsync(CancellationToken cancellationToken)
    {
        var settled = Now - Settled;
        var open = await db.InspectionCases.AsNoTracking()
            .Where(c => c.Status != InspectionCaseStatuses.Closed)
            .OrderBy(c => c.FailedAt)
            .ToListAsync(cancellationToken);
        var trips = new HashSet<Guid>();
        foreach (var row in open)
        {
            db.ChangeTracker.Clear();
            try
            {
                var detailStatus = await db.TransportRequestDetails.AsNoTracking().Where(d => d.Id == row.DetailId)
                    .Select(d => d.Status).FirstAsync(cancellationToken);
                if (TransportRequest.IsTerminal(detailStatus))
                {
                    // Its line ended another way (unloaded by scan after a cancel).
                    await ChangeAsync(row.Id, (c, _) => c.Close(
                        detailStatus == TransportRequestDetailStatus.COMPLETED ? InspectionCaseOutcomes.Delivered : InspectionCaseOutcomes.TripEnded,
                        null, Now), cancellationToken);
                    await PublishAsync(await FindAsync(row.Id, cancellationToken, scoped: false), InspectionCaseEvents.Closed, null, cancellationToken);
                    continue;
                }

                if (row.UpdatedAt > settled) continue;
                if (row.IssueId is null) await LinkIssueAsync(row.Id, cancellationToken);
                if (row is { Status: InspectionCaseStatuses.Cleared, IssueResolvedAt: null }) await SettleAsync(row.Id, cancellationToken);
                if (row is { Status: InspectionCaseStatuses.Moving, RedeliveryJobId: null, TripId: { } trip } && trips.Add(trip))
                    await ResumeTripAsync(row.TransportRequestId, trip, row.WarehouseId, cancellationToken);
                await RemindAsync(row, cancellationToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                logger.LogWarning(exception, "Inspection case {CaseId} could not be brought up to date; tried again", row.Id);
            }
        }
    }

    private async Task ResumeTripAsync(Guid requestId, Guid tripId, Guid warehouseId, CancellationToken cancellationToken)
    {
        var map = (await navigation.GetPublishedMapsAsync(cancellationToken)).FirstOrDefault(m => m.WarehouseId == warehouseId);
        if (map is null) return;
        var request = await LoadRequestAsync(requestId, cancellationToken);
        var cases = await db.InspectionCases.AsNoTracking().Where(c => c.TripId == tripId).ToListAsync(cancellationToken);
        var snapshot = SnapshotOf(request, cases, map.Id);
        try
        {
            await ProvisionTripAsync(tripId, snapshot, await PlanAsync(snapshot, tripId, cancellationToken), cancellationToken);
            logger.LogInformation("Inspection trip {TripId}: its Job was made after an interruption", tripId);
        }
        catch (AppException exception)
        {
            logger.LogWarning(exception, "Inspection trip {TripId} cannot run; its containers wait at the inspection again", tripId);
            await UndoTripAsync(requestId, tripId, cancellationToken);
        }
    }

    /// <summary>Waiting for a person too long: the Administrators hear it once per step (a report sent back counts again).</summary>
    private async Task RemindAsync(InspectionCase row, CancellationToken cancellationToken)
    {
        var minutes = options?.Value.OverdueMinutes ?? new InspectionCaseOptions().OverdueMinutes;
        if (minutes <= 0 || row.Status == InspectionCaseStatuses.Moving) return;
        var since = row.Status switch
        {
            InspectionCaseStatuses.AwaitingApproval => row.ReportedAt ?? row.FailedAt,
            InspectionCaseStatuses.Cleared => row.DecidedAt ?? row.ReportedAt ?? row.FailedAt,
            _ => row.DecidedAt ?? row.FailedAt
        };
        if (since > Now.AddMinutes(-minutes) || row.RemindedAt >= since) return;
        await ChangeAsync(row.Id, (c, _) => c.RemindedAt = Now, cancellationToken, touch: false);
        await PublishAsync(row, InspectionCaseEvents.Overdue, $"{(int)(Now - since).TotalMinutes}", cancellationToken);
    }

    /// <summary>The issue and the hold are written by the Job engine right after the failure; here they are made sure of.</summary>
    private async Task LinkIssueAsync(Guid id, CancellationToken cancellationToken)
    {
        var row = await FindAsync(id, cancellationToken, scoped: false);
        if (row.IssueId is not null) return;
        var issueId = await issues.ReportContainerProblemAsync(
            new ContainerProblemDraft(
                ContainerProblemDraft.FailureKey(row.JobId, row.ContainerId), row.JobId, row.JobNo, row.JobStepId, row.StepKey, row.ContainerId,
                row.TransportRequestId, row.RobotId, row.FailedBy, row.Defects[0], row.Defects,
                $"{string.Join(", ", row.Defects)}: {row.FailureNote.TrimEnd('.', ' ')}. Failed the quality inspection of Job {row.JobNo}; held there.",
                RemovedFromJob: true, HeldAtEndpointId: row.EndpointId, InspectionWarehouseId: row.WarehouseId),
            cancellationToken);
        await holds.HoldAsync(
            new ContainerHoldRequest(row.ContainerId, row.Defects[0], issueId, ContainerHoldMode.NOW, row.EndpointId, row.JobId, row.FailedBy, row.FailureNote),
            cancellationToken);
        await ChangeAsync(id, (c, _) => c.IssueId = issueId, cancellationToken);
    }

    // ------------------------------------------------------------------ helpers

    private Guid Actor() => currentUser.AccountId ?? throw new AppException("Sign in first.", 401, "unauthenticated");

    private async Task<InspectionCase> FindAsync(Guid id, CancellationToken cancellationToken, bool scoped = true)
    {
        var row = await db.InspectionCases.AsNoTracking().FirstOrDefaultAsync(c => c.Id == id, cancellationToken);
        if (row is null || (scoped && currentUser.IsStaff
            && await staffWarehouse.GetOperatingWarehouseIdAsync(cancellationToken) != row.WarehouseId))
            throw new NotFoundException("The inspection case was not found.", "inspection_case_not_found");
        return row;
    }

    private async Task<TransportRequest> LoadRequestAsync(Guid id, CancellationToken cancellationToken) =>
        await db.TransportRequests.Include(r => r.Details).FirstAsync(r => r.Id == id, cancellationToken);

    /// <summary>One change of a case and its request under the request's lock, read fresh.</summary>
    private async Task<TransportRequest> ChangeAsync(
        Guid id, Action<InspectionCase, TransportRequest> change, CancellationToken cancellationToken, bool touch = true)
    {
        db.ChangeTracker.Clear();
        var requestId = await db.InspectionCases.AsNoTracking().Where(c => c.Id == id).Select(c => c.TransportRequestId).FirstAsync(cancellationToken);
        await using var transaction = await TransportRequestWriteLock.AcquireAsync(db, requestId, cancellationToken);
        var request = await LoadRequestAsync(requestId, cancellationToken);
        var row = await db.InspectionCases.FirstAsync(c => c.Id == id, cancellationToken);
        change(row, request);
        if (touch) row.UpdatedAt = Now;
        row.Version++;
        await SaveAsync(cancellationToken);
        if (transaction is not null) await transaction.CommitAsync(cancellationToken);
        return request;
    }

    private async Task SaveAsync(CancellationToken cancellationToken)
    {
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            db.ChangeTracker.Clear();
            throw new ConflictException("This inspection case changed. Refresh it.", "inspection_case_state_changed");
        }
    }

    /// <summary>
    /// The line of a container that will not be carried any further in this request: COMPLETED when it got where the request
    /// wanted it, otherwise not delivered (CANCELLED when the request was cancelled, FAILED when not).
    /// </summary>
    private void CloseDetail(TransportRequest request, InspectionCase row, bool delivered)
    {
        var detail = request.Details.First(d => d.Id == row.DetailId);
        detail.Status = delivered ? TransportRequestDetailStatus.COMPLETED : NotDelivered(request);
        detail.UpdatedAt = Now;
        request.ApplyDetailProgress(Now);
    }

    internal static TransportRequestDetailStatus NotDelivered(TransportRequest request) =>
        request.Status == TransportRequestStatus.CANCELLING ? TransportRequestDetailStatus.CANCELLED : TransportRequestDetailStatus.FAILED;

    private async Task EnsureReadyToLeaveAsync(InspectionCase row, CancellationToken cancellationToken)
    {
        if (row.Status == InspectionCaseStatuses.Moving)
            throw new ConflictException($"Job {row.RedeliveryJobNo} already fetches it.", "inspection_case_moving");
        if (row.Status != InspectionCaseStatuses.Cleared)
            throw new ConflictException(
                "File the inspection report first; the container is held until it is accepted.", "inspection_case_not_cleared");
        if (row.IssueResolvedAt is null) await SettleAsync(row.Id, cancellationToken);
        if (await db.StockPostings.AnyAsync(p => p.ContainerId == row.ContainerId && p.PostedAt == null, cancellationToken))
            throw new ConflictException("Warehouse is still booking the last move of this container. Try again in a moment.", "stock_posting_pending");
    }

    private async Task<StorageLocationSnapshot> ShelfAsync(Guid id, Guid warehouseId, CancellationToken cancellationToken)
    {
        var shelf = (await warehouse.GetStorageLocationsAsync([id], cancellationToken)).FirstOrDefault();
        return shelf is { IsActive: true } && shelf.WarehouseId == warehouseId
            ? shelf
            : throw new DomainValidationException("Choose an active shelf of this warehouse.", "storage_location_not_found");
    }

    private static void RequireBarcode(string expected, string? scanned)
    {
        if (string.IsNullOrWhiteSpace(scanned))
            throw new DomainValidationException("Scan the container.", "inspection_barcode_required");
        if (!string.Equals(expected.Trim(), scanned.Trim(), StringComparison.OrdinalIgnoreCase))
            throw new DomainValidationException($"The scanned label is not container {expected}.", "inspection_barcode_mismatch");
    }

    private async Task PublishAsync(InspectionCase row, string kind, string? note, CancellationToken cancellationToken)
    {
        var code = await db.TransportRequests.AsNoTracking().Where(r => r.Id == row.TransportRequestId).Select(r => r.RequestCode).FirstAsync(cancellationToken);
        var barcode = (await warehouse.GetContainersAsync([row.ContainerId], cancellationToken)).FirstOrDefault()?.Barcode;
        var endpoint = row.EndpointId is { } at ? (await navigation.GetEndpointsAsync([at], cancellationToken)).FirstOrDefault()?.Code : null;
        await events.PublishAsync(
            new InspectionCaseChanged(row.Id, kind, row.Status, row.TransportRequestId, code, row.ContainerId, barcode, row.WarehouseId, endpoint,
                row.Defects, row.Disposition, row.ReportedBy, currentUser.AccountId, note),
            cancellationToken);
    }

    private async Task PublishProgressAsync(TransportRequest request, Guid? containerId, CancellationToken cancellationToken)
    {
        await events.PublishAsync(
            TransportRequestEvents.Progressed(request, request.Details.FirstOrDefault(d => d.ContainerId == containerId)), cancellationToken);
        if (request.CancelRequestedAt is null) return;
        try
        {
            await cancellations.RefreshForRequestAsync(request.Id, cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "Refreshing the cancellation of request {RequestId} failed; the background refresh catches up", request.Id);
        }
    }

    private async Task<IReadOnlyList<InspectionCaseDto>> BuildAsync(IReadOnlyList<InspectionCase> rows, CancellationToken cancellationToken)
    {
        if (rows.Count == 0) return [];
        var requestIds = rows.Select(r => r.TransportRequestId).Distinct().ToList();
        var requests = await db.TransportRequests.AsNoTracking().Include(r => r.Details)
            .Where(r => requestIds.Contains(r.Id)).ToDictionaryAsync(r => r.Id, cancellationToken);
        var boxes = new Dictionary<Guid, ContainerHoldSnapshot?>();
        foreach (var id in rows.Select(r => r.ContainerId).Distinct()) boxes[id] = await holds.GetAsync(id, cancellationToken);
        var details = rows.ToDictionary(r => r.Id, r => requests[r.TransportRequestId].Details.First(d => d.Id == r.DetailId));
        var shelves = (await warehouse.GetStorageLocationsAsync(
                rows.Select(r => r.OriginalStorageLocationId).Concat(details.Values.Select(d => d.DestinationStorageLocationId)).OfType<Guid>().Distinct().ToList(),
                cancellationToken))
            .ToDictionary(l => l.Id, l => l.Code);
        var endpoints = (await navigation.GetEndpointsAsync(
                rows.Select(r => r.EndpointId).OfType<Guid>().Concat(rows.Select(r => r.OriginalEndpointId))
                    .Concat(details.Values.Select(d => d.DestinationEndpointId)).Distinct().ToList(),
                cancellationToken))
            .ToDictionary(e => e.Id, e => e.Code);
        var names = await accounts.GetNamesAsync(
            rows.SelectMany(r => new[] { r.FailedBy, r.ReportedBy, r.DecidedBy }).OfType<Guid>().Distinct().ToList(), cancellationToken);
        var photos = await inspectionIssues.CountPhotosAsync(rows.Select(r => r.IssueId).OfType<Guid>().Distinct().ToList(), cancellationToken);

        return rows.Select(r =>
        {
            var request = requests[r.TransportRequestId];
            var detail = details[r.Id];
            var box = boxes[r.ContainerId];
            var count = r.IssueId is { } issue ? photos.GetValueOrDefault(issue) : null;
            return new InspectionCaseDto(
                r.Id, r.Status, r.TransportRequestId, request.RequestCode, request.Status.ToString(), r.ContainerId, box?.Barcode, box?.ContentsQuantity,
                r.JobId, r.JobNo, r.WarehouseId, r.EndpointId, r.EndpointId is { } at ? endpoints.GetValueOrDefault(at) : null,
                r.IssueId, count?.Before ?? 0, count?.After ?? 0, r.Defects, r.FailureNote, r.FailedBy, Name(r.FailedBy), r.FailedAt,
                r.AllowedDispositions, r.Disposition, r.GoodQuantity, r.ReportNote, r.ReportedBy, Name(r.ReportedBy), r.ReportedAt,
                r.ApprovalRequired, Name(r.DecidedBy), r.DecidedAt, r.RejectionReason,
                r.WasBoundForShelf,
                r.OriginalStorageLocationId is { } shelf ? shelves.GetValueOrDefault(shelf) : null,
                endpoints.GetValueOrDefault(r.OriginalEndpointId),
                detail.DestinationStorageLocationId is { } to ? shelves.GetValueOrDefault(to) : endpoints.GetValueOrDefault(detail.DestinationEndpointId),
                r.RedeliveryJobId, r.RedeliveryJobNo, r.Outcome, r.ClosedAt,
                request.Status == TransportRequestStatus.CANCELLING && !r.WasBoundForShelf,
                ActionsFor(r), r.Version);
        }).ToList();

        string? Name(Guid? id) => id is { } account ? names.GetValueOrDefault(account) : null;
    }

    private IReadOnlyList<string> ActionsFor(InspectionCase row)
    {
        if (!currentUser.IsAdmin && !currentUser.IsStaff) return [];
        return row.Status switch
        {
            InspectionCaseStatuses.AwaitingReport => [InspectionCaseActions.Report],
            InspectionCaseStatuses.AwaitingApproval when currentUser.IsAdmin => [InspectionCaseActions.Approve, InspectionCaseActions.Reject],
            InspectionCaseStatuses.Cleared => [InspectionCaseActions.HandCarry, InspectionCaseActions.Redeliver],
            _ => []
        };
    }
}

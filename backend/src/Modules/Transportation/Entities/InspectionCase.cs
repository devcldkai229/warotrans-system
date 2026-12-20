using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;

namespace WaroTrans.Transportation.Entities;

/// <summary>
/// One container that failed the quality inspection, from the moment it was taken off its robot until it is on a shelf,
/// at its gate, or out of the stock. It stays at the inspection point all along (there is no quarantine area): the person
/// there deals with the goods, files the report with photos, then carries the container to a shelf or asks for a robot,
/// which comes in a new Job of the same request.
/// <code>AWAITING_REPORT → (AWAITING_APPROVAL →) CLEARED → MOVING → CLOSED</code>
/// </summary>
public sealed class InspectionCase
{
    public Guid Id { get; set; }
    public Guid TransportRequestId { get; set; }
    public Guid DetailId { get; set; }
    public Guid ContainerId { get; set; }
    public Guid WarehouseId { get; set; }
    public string Status { get; set; } = InspectionCaseStatuses.AwaitingReport;

    // What happened at the inspection.
    public Guid JobId { get; set; }
    public string JobNo { get; set; } = string.Empty;
    public Guid? JobStepId { get; set; }
    public string? StepKey { get; set; }
    public Guid? RobotId { get; set; }

    /// <summary>The inspection point it stands at (on the map its next trip runs on).</summary>
    public Guid? EndpointId { get; set; }
    public List<string> Defects { get; set; } = [];
    public string FailureNote { get; set; } = string.Empty;
    public Guid? FailedBy { get; set; }
    public DateTimeOffset FailedAt { get; set; }

    /// <summary>Its issue in Operations (photos, history). Null until that issue is known to exist.</summary>
    public Guid? IssueId { get; set; }
    public DateTimeOffset? IssueResolvedAt { get; set; }

    // Where the request wanted it: kept, because returning it to a shelf changes the destination of the detail.
    public Guid? OriginalStorageLocationId { get; set; }
    public Guid OriginalEndpointId { get; set; }
    public short? OriginalLevelNo { get; set; }

    // The report.
    public string? Disposition { get; set; }
    public decimal? GoodQuantity { get; set; }
    public string? ReportNote { get; set; }
    public string? ScannedBarcode { get; set; }
    public Guid? ReportedBy { get; set; }
    public DateTimeOffset? ReportedAt { get; set; }

    // Taking goods out of the stock is an Administrator's decision.
    public bool ApprovalRequired { get; set; }
    public Guid? DecidedBy { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }
    public string? RejectionReason { get; set; }

    // The way on: one robot trip (shared by the containers asked for together) or by hand.
    public Guid? TripId { get; set; }
    public Guid? RedeliveryJobId { get; set; }
    public string? RedeliveryJobNo { get; set; }
    public Guid? MoveRequestedBy { get; set; }
    public DateTimeOffset? MoveRequestedAt { get; set; }

    public string? Outcome { get; set; }
    public DateTimeOffset? ClosedAt { get; set; }
    public Guid? ClosedBy { get; set; }
    public DateTimeOffset? RemindedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
    public int Version { get; set; }

    public bool IsOpen => Status != InspectionCaseStatuses.Closed;

    /// <summary>The request put it away on a shelf (inbound, relocation); otherwise it was on its way out to a gate.</summary>
    public bool WasBoundForShelf => OriginalStorageLocationId is not null;

    public static InspectionCase Open(
        TransportRequestDetail detail, Guid warehouseId, Guid jobId, string jobNo, Guid? jobStepId, string? stepKey, Guid? robotId,
        Guid? endpointId, IReadOnlyList<string> defects, string note, Guid? actorId, DateTimeOffset now, InspectionCase? earlier = null) =>
        new()
        {
            Id = Guid.NewGuid(),
            TransportRequestId = detail.TransportRequestId,
            DetailId = detail.Id,
            ContainerId = detail.ContainerId,
            WarehouseId = warehouseId,
            JobId = jobId,
            JobNo = jobNo,
            JobStepId = jobStepId,
            StepKey = stepKey,
            RobotId = robotId,
            EndpointId = endpointId ?? earlier?.EndpointId,
            Defects = defects.Count > 0 ? defects.ToList() : [ContainerProblemCodes.Other],
            FailureNote = note.Length > 500 ? note[..500] : note,
            FailedBy = actorId,
            FailedAt = now,
            OriginalStorageLocationId = earlier is null ? detail.DestinationStorageLocationId : earlier.OriginalStorageLocationId,
            OriginalEndpointId = earlier?.OriginalEndpointId ?? detail.DestinationEndpointId,
            OriginalLevelNo = earlier is null ? detail.DestinationLevelNo : earlier.OriginalLevelNo,
            CreatedAt = now,
            UpdatedAt = now
        };

    public IReadOnlyList<string> AllowedDispositions => ContainerProblemCodes.OutcomesForAll(Defects);

    public void Report(string disposition, decimal? goodQuantity, string note, string? scannedBarcode, Guid actor, bool actorDecides, DateTimeOffset now)
    {
        Require(InspectionCaseStatuses.AwaitingReport);
        if (!AllowedDispositions.Contains(disposition))
            throw new DomainValidationException(
                $"{disposition} does not fit {string.Join(", ", Defects)}: choose {string.Join(", ", AllowedDispositions)}.",
                "inspection_disposition_not_allowed");
        if (disposition == ContainerHoldOutcomes.AdjustQuantity && goodQuantity is not > 0)
            throw new DomainValidationException("Enter the counted quantity.", "container_quantity_required");

        Disposition = disposition;
        GoodQuantity = disposition == ContainerHoldOutcomes.AdjustQuantity ? goodQuantity : null;
        ReportNote = note;
        ScannedBarcode = scannedBarcode;
        ReportedBy = actor;
        ReportedAt = now;
        ApprovalRequired = ContainerHoldOutcomes.RemovesFromStock(disposition);
        RejectionReason = null;
        DecidedBy = ApprovalRequired && actorDecides ? actor : null;
        DecidedAt = ApprovalRequired && actorDecides ? now : null;
        Move(ApprovalRequired && !actorDecides ? InspectionCaseStatuses.AwaitingApproval : InspectionCaseStatuses.Cleared, now);
    }

    public void Approve(Guid actor, DateTimeOffset now)
    {
        Require(InspectionCaseStatuses.AwaitingApproval);
        DecidedBy = actor;
        DecidedAt = now;
        Move(InspectionCaseStatuses.Cleared, now);
    }

    /// <summary>The Administrator does not agree: the person at the inspection looks again and files a new report.</summary>
    public void Reject(Guid actor, string reason, DateTimeOffset now)
    {
        Require(InspectionCaseStatuses.AwaitingApproval);
        DecidedBy = actor;
        DecidedAt = now;
        RejectionReason = reason;
        Move(InspectionCaseStatuses.AwaitingReport, now);
    }

    public void StartMoving(Guid tripId, Guid endpointId, Guid actor, DateTimeOffset now)
    {
        Require(InspectionCaseStatuses.Cleared);
        TripId = tripId;
        EndpointId = endpointId;
        RedeliveryJobId = null;
        RedeliveryJobNo = null;
        MoveRequestedBy = actor;
        MoveRequestedAt = now;
        Move(InspectionCaseStatuses.Moving, now);
    }

    /// <summary>The robot trip ended before it was loaded: the container still stands at the inspection point.</summary>
    public void BackToCleared(DateTimeOffset now)
    {
        Require(InspectionCaseStatuses.Moving);
        TripId = null;
        Move(InspectionCaseStatuses.Cleared, now);
    }

    public void Close(string outcome, Guid? actor, DateTimeOffset now)
    {
        if (!IsOpen) return;
        Outcome = outcome;
        ClosedAt = now;
        ClosedBy = actor;
        Move(InspectionCaseStatuses.Closed, now);
    }

    private void Require(string status)
    {
        if (Status != status)
            throw new ConflictException($"This inspection case is {Status}, not {status}. Refresh it.", "inspection_case_state_changed");
    }

    private void Move(string status, DateTimeOffset now)
    {
        Status = status;
        UpdatedAt = now;
        Version++;
    }
}

public static class InspectionCaseStatuses
{
    /// <summary>Held at the inspection point: the person there deals with the goods and files the report.</summary>
    public const string AwaitingReport = "AWAITING_REPORT";

    /// <summary>The report takes the goods out of the stock: an Administrator decides.</summary>
    public const string AwaitingApproval = "AWAITING_APPROVAL";

    /// <summary>The goods are fine to go: carry them by hand or ask for a robot.</summary>
    public const string Cleared = "CLEARED";

    /// <summary>A new Job of the request fetches it.</summary>
    public const string Moving = "MOVING";

    public const string Closed = "CLOSED";

    public static readonly IReadOnlyList<string> All = [AwaitingReport, AwaitingApproval, Cleared, Moving, Closed];
}

/// <summary>How an inspection case ended. A container taken out of the stock ends with its disposition (SCRAP, LOST, RETURN_SUPPLIER).</summary>
public static class InspectionCaseOutcomes
{
    /// <summary>It got where the request wanted it: a shelf for an inbound, the gate for an outbound.</summary>
    public const string Delivered = "DELIVERED";

    /// <summary>It went back to a shelf instead: an outbound line not shipped, or the request was cancelled.</summary>
    public const string ReturnedToShelf = "RETURNED_TO_SHELF";

    /// <summary>It failed again before the robot took it: a new case follows.</summary>
    public const string FailedAgain = "FAILED_AGAIN";

    /// <summary>The trip ended otherwise (a problem at the drop-off, unloaded after a cancel): its Job and issue say how.</summary>
    public const string TripEnded = "TRIP_ENDED";
}

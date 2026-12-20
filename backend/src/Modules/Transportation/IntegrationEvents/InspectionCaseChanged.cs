using WaroTrans.BuildingBlocks.Abstractions;

namespace WaroTrans.Transportation.IntegrationEvents;

/// <summary>
/// A container held at the quality inspection moved on (<see cref="InspectionCaseEvents"/>), or waits too long. Consumed by
/// notifications and live pages.
/// </summary>
public sealed record InspectionCaseChanged(
    Guid CaseId,
    string Kind,
    string CaseStatus,
    Guid RequestId,
    string RequestCode,
    Guid ContainerId,
    string? Barcode,
    Guid WarehouseId,
    string? EndpointCode,
    IReadOnlyList<string> Defects,
    string? Disposition,
    Guid? ReportedBy,
    Guid? ActorId,
    string? Note) : IIntegrationEvent
{
    public Guid EventId { get; } = Guid.NewGuid();
    public DateTimeOffset OccurredAt { get; } = DateTimeOffset.UtcNow;
}

public static class InspectionCaseEvents
{
    public const string Opened = "OPENED";
    public const string ApprovalNeeded = "APPROVAL_NEEDED";
    public const string Rejected = "REJECTED";
    public const string Cleared = "CLEARED";
    public const string Moving = "MOVING";

    /// <summary>The robot trip ended before it took the container: it still waits at the inspection point.</summary>
    public const string TripCancelled = "TRIP_CANCELLED";
    public const string Closed = "CLOSED";

    /// <summary>Nobody moved it on for a long time.</summary>
    public const string Overdue = "OVERDUE";
}

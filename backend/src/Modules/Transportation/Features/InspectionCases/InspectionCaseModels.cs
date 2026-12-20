namespace WaroTrans.Transportation.Features.InspectionCases;

/// <summary>Section "InspectionCases".</summary>
public sealed class InspectionCaseOptions
{
    public const string SectionName = "InspectionCases";

    /// <summary>A container waiting at the inspection point this long is reported to the Administrators, once per step. 0: never.</summary>
    public int OverdueMinutes { get; set; } = 30;
}

/// <param name="Disposition">What was done with the goods (a ContainerHoldOutcomes value the problems allow).</param>
/// <param name="GoodQuantity">The goods left in the box, with ADJUST_QUANTITY.</param>
/// <param name="ScannedBarcode">The label of the container, scanned (not for LOST).</param>
public sealed record ReportInspectionCaseBody(string Disposition, string? Note, decimal? GoodQuantity = null, string? ScannedBarcode = null);

public sealed record RejectInspectionCaseBody(string? Reason);

/// <summary>A person carried it from the inspection point to this shelf.</summary>
public sealed record HandCarryInspectionCaseBody(Guid StorageLocationId, short? LevelNo, string? ScannedBarcode, string? Note = null);

/// <param name="CaseIds">Containers of one request, carried together (split over trips when one robot cannot take them all).</param>
/// <param name="Destination">ORIGINAL (where the request wanted it) or SHELF.</param>
public sealed record RedeliverInspectionCasesBody(
    IReadOnlyList<Guid> CaseIds, string Destination, Guid? StorageLocationId = null, short? LevelNo = null);

public static class RedeliveryDestinations
{
    public const string Original = "ORIGINAL";
    public const string Shelf = "SHELF";
}

public static class InspectionCaseActions
{
    public const string Report = "REPORT";
    public const string Approve = "APPROVE";
    public const string Reject = "REJECT";
    public const string HandCarry = "HAND_CARRY";
    public const string Redeliver = "REDELIVER";
}

/// <param name="DestinationCode">Where it goes or went: the shelf or the gate of its line now.</param>
/// <param name="OriginalIsShelf">The request wanted it on a shelf (inbound); false: at an outbound gate.</param>
/// <param name="ShelfOnly">The request was cancelled: it may only go to a shelf.</param>
/// <param name="Actions">What the caller may do now (<see cref="InspectionCaseActions"/>).</param>
public sealed record InspectionCaseDto(
    Guid Id,
    string Status,
    Guid TransportRequestId,
    string RequestCode,
    string RequestStatus,
    Guid ContainerId,
    string? Barcode,
    decimal? ContentsQuantity,
    Guid JobId,
    string JobNo,
    Guid WarehouseId,
    Guid? EndpointId,
    string? EndpointCode,
    Guid? IssueId,
    int BeforePhotos,
    int AfterPhotos,
    IReadOnlyList<string> Defects,
    string FailureNote,
    Guid? FailedBy,
    string? FailedByName,
    DateTimeOffset FailedAt,
    IReadOnlyList<string> AllowedDispositions,
    string? Disposition,
    decimal? GoodQuantity,
    string? ReportNote,
    Guid? ReportedBy,
    string? ReportedByName,
    DateTimeOffset? ReportedAt,
    bool ApprovalRequired,
    string? DecidedByName,
    DateTimeOffset? DecidedAt,
    string? RejectionReason,
    bool OriginalIsShelf,
    string? OriginalStorageLocationCode,
    string? OriginalEndpointCode,
    string? DestinationCode,
    Guid? RedeliveryJobId,
    string? RedeliveryJobNo,
    string? Outcome,
    DateTimeOffset? ClosedAt,
    bool ShelfOnly,
    IReadOnlyList<string> Actions,
    int Version);

public sealed record ListInspectionCasesResponse(int Total, IReadOnlyList<InspectionCaseDto> Items);

/// <summary>The case of one container as the request shows it on its line.</summary>
public sealed record InspectionCaseSummary(
    Guid Id,
    string Status,
    Guid? IssueId,
    string? Disposition,
    string? Outcome,
    Guid? RedeliveryJobId,
    string? RedeliveryJobNo);

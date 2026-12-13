namespace WaroTrans.Transportation.Features.ListTransportRequests;

public sealed record TransportRequestListItemResponse(
    Guid Id,
    string RequestCode,
    string Status,
    Guid WarehouseId,
    Guid MapVersionId,
    Guid WorkflowId,
    Guid RequestedBy,
    string? Note,
    DateTimeOffset SubmittedAt,
    int DetailCount,
    IReadOnlyList<TransportRequestListDetailSummary> Details,
    IReadOnlyList<WaroTrans.BuildingBlocks.Abstractions.ActionAvailability> AvailableActions,
    string? RequestedByName = null,
    PayloadRecoveryBadge? PayloadRecovery = null,
    int JobCount = 0);

/// <summary>
/// The request has cargo stuck on a failed robot: its payload recovery goes before every queued Job, the case opened
/// first first. <paramref name="QueuePosition"/> 1 is served first.
/// </summary>
public sealed record PayloadRecoveryBadge(
    Guid JobId,
    string JobNo,
    int QueuePosition,
    DateTimeOffset OpenedAt,
    string? Phase,
    bool RescueRobotAssigned);

/// <summary>A request pinned at the top of the list because of an open payload recovery.</summary>
public sealed record PinnedPayloadRecovery(
    Guid TransportRequestId,
    string RequestCode,
    string Status,
    PayloadRecoveryBadge Recovery);

public sealed record TransportRequestListDetailSummary(
    Guid Id,
    int SequenceNo,
    Guid ContainerId,
    string? ContainerBarcode,
    Guid SourceEndpointId,
    string? SourceEndpointCode,
    Guid DestinationEndpointId,
    string? DestinationEndpointCode,
    string Status);

public sealed record ListTransportRequestsResponse(
    IReadOnlyList<TransportRequestListItemResponse> Items,
    int Total,
    IReadOnlyList<PinnedPayloadRecovery>? PayloadRecoveries = null);

namespace WaroTrans.WorkflowExecution.Features.ConfirmJobStep;

/// <param name="ContainerId">Scanned container. Required for PICKUP_CONFIRM / DROPOFF_CONFIRM.</param>
/// <param name="ScannedBarcode">What was actually scanned, when there is a scan: the server compares it too.</param>
/// <param name="InspectionResult">PASSED or FAILED. Required for INSPECTION_CONFIRM (a FAILED result needs a note), refused elsewhere.</param>
/// <param name="Defects">A FAILED inspection: the problems found (container problem codes); none is OTHER. That container
/// leaves the Job at the inspection point and is held there.</param>
/// <param name="RemovedFromRobot">A FAILED inspection: the person took that container off the robot (required, QI-9), so the
/// robot never drives on with a container the system believes was left at the inspection.</param>
/// <param name="LocationCode">N7, DROPOFF_CONFIRM at a shelf: the shelf label scanned where the container was put. Not the
/// destination shelf: refused unless <paramref name="PutawayReason"/> says why (the destination was full).</param>
/// <param name="LevelNo">The shelf level it was put on (default: the planned level on the planned shelf, else 1).</param>
/// <param name="PutawayReason">SHELF_FULL, LEVEL_FULL or SHELF_BLOCKED: the planned place could not take it.</param>
public sealed record ConfirmJobStepRequest(
    Guid? ContainerId, string? Note, string? ScannedBarcode = null, string? InspectionResult = null, IReadOnlyList<string>? Defects = null,
    bool? RemovedFromRobot = null, string? LocationCode = null, short? LevelNo = null, string? PutawayReason = null);

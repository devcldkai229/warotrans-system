using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Confirmation channel for a HUMAN_INTERACTION step. Staff App carries a user id;
/// the physical robot button carries a robot id and MQTT message id (no Staff identity).
/// </summary>
public sealed record HumanConfirmationSource(
    ConfirmationSource Channel,
    Guid? UserId = null,
    Guid? RobotId = null,
    Guid? MessageId = null,
    string? Note = null,
    string? ScannedBarcode = null,
    string? InspectionResult = null,
    IReadOnlyList<string>? Defects = null,
    bool RemovedFromRobot = false,
    // N7: a drop-off at a shelf: the label scanned there, its level, and why it is not the planned place (SHELF_FULL …).
    string? LocationCode = null,
    short? LevelNo = null,
    string? PutawayReason = null)
{
    /// <param name="defects">A FAILED inspection: every problem found (container problem codes).</param>
    /// <param name="removedFromRobot">A FAILED inspection: the person says they took that container off the robot (QI-9).</param>
    public static HumanConfirmationSource StaffApp(
        Guid userId, string? note = null, string? scannedBarcode = null, string? inspectionResult = null, IReadOnlyList<string>? defects = null,
        bool removedFromRobot = false, string? locationCode = null, short? levelNo = null, string? putawayReason = null) =>
        new(ConfirmationSource.STAFF_APP, UserId: userId, Note: note, ScannedBarcode: scannedBarcode, InspectionResult: inspectionResult,
            Defects: defects, RemovedFromRobot: removedFromRobot, LocationCode: locationCode, LevelNo: levelNo, PutawayReason: putawayReason);

    public static HumanConfirmationSource RobotButton(Guid robotId, Guid messageId) =>
        new(ConfirmationSource.ROBOT_BUTTON, RobotId: robotId, MessageId: messageId);
}

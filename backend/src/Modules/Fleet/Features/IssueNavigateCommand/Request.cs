using WaroTrans.BuildingBlocks.Mqtt.Messages;

namespace WaroTrans.Fleet.Features.IssueNavigateCommand;

public sealed record IssueNavigateCommandRequest(
    double X,
    double Y,
    double Yaw,
    string? FrameId,
    Guid? JobId,
    Guid? JobAssignmentId,
    Guid? JobStepId,
    RouteGrantPayload? Route = null,
    AuthorityPayload? Authority = null,
    double? TimeoutSeconds = null,
    double? PositionTolerance = null,
    bool? HeadingRequired = null);

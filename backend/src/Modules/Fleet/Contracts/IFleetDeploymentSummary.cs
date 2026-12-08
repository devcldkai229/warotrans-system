namespace WaroTrans.Fleet.Contracts;

/// <summary>Per robot, what a deploy or a runtime stop must wait for (design §11.2 deploy guard).</summary>
public interface IFleetDeploymentSummary
{
    Task<IReadOnlyList<RobotDeploymentState>> GetAsync(CancellationToken cancellationToken = default);
}

/// <param name="InFlightCommands">Commands SENT/ACKED/RUNNING (motion authority still out on the robot).</param>
/// <param name="Safe">Enabled robots: not navigating, no command in flight, not in manual drive. A disabled or offline robot
/// with nothing in flight is safe as well (it cannot be moving under the Host's authority).</param>
public sealed record RobotDeploymentState(
    string Code,
    bool IsEnabled,
    bool IsOnline,
    string Status,
    string? NavigationStatus,
    bool MotionHeld,
    bool InManualMode,
    IReadOnlyList<string> InFlightCommands,
    DateTimeOffset? LastTelemetryAt,
    bool Safe,
    string? Reason);

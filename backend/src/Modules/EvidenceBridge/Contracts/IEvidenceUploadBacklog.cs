namespace WaroTrans.EvidenceBridge.Contracts;

/// <summary>The Recorder's view of uploads still owed by the robots (deploy guard).</summary>
public interface IEvidenceUploadBacklog
{
    /// <summary>Null error: the Recorder answered. Evidence off: zeros with Error "evidence_disabled".</summary>
    Task<EvidenceUploadBacklog> GetAsync(CancellationToken cancellationToken = default);
}

public sealed record RobotEvidenceBacklog(string RobotCode, int OpenRecordings, int PendingSegments, DateTimeOffset? LastHeartbeatAtUtc);

public sealed record EvidenceUploadBacklog(
    int OpenRecordings,
    int StaleRecordings,
    int PendingSegments,
    IReadOnlyList<RobotEvidenceBacklog> Robots,
    string? Error);

using Microsoft.EntityFrameworkCore;
using WaroTrans.Evidence.Enums;
using WaroTrans.Evidence.Persistence;
using WaroTrans.Evidence.Recorder.Services;

namespace WaroTrans.Evidence.Recorder.Features.Integrations.UploadBacklog;

/// <summary>
/// GET /api/evidence/integrations/upload-backlog (service token): what the robots still have to upload, for the Host's
/// deploy guard. A recording still open with a heartbeat in the last <see cref="StaleAfter"/> is "open"; an older open
/// one is "stale" (an orphan the robot will finish or quarantine). Segments registered but not yet uploaded are
/// "pending"; footage still only in a robot's spool (not registered yet) is invisible here.
/// </summary>
internal static class UploadBacklogEndpoint
{
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(10);

    private static readonly RecordingStatus[] Open = [RecordingStatus.PENDING, RecordingStatus.RECORDING, RecordingStatus.FINALIZING, RecordingStatus.UPLOADING];
    private static readonly SegmentUploadStatus[] Pending = [SegmentUploadStatus.REGISTERED, SegmentUploadStatus.UPLOAD_PENDING, SegmentUploadStatus.UPLOADING];

    public static void Map(RouteGroupBuilder group) =>
        group.MapGet("/integrations/upload-backlog", async (EvidenceDbContext db, TimeProvider clock, CancellationToken ct) =>
            {
                var staleBefore = clock.GetUtcNow() - StaleAfter;
                var recordings = await db.Recordings.AsNoTracking()
                    .Where(r => Open.Contains(r.Status))
                    .Select(r => new { Robot = r.Run.RobotId, r.LastHeartbeatAtUtc, r.StartedAtUtc })
                    .ToListAsync(ct);
                var segments = await db.Segments.AsNoTracking()
                    .Where(s => Pending.Contains(s.UploadStatus))
                    .Select(s => new { Robot = db.Recordings.Where(r => r.Id == s.RecordingId).Select(r => r.Run.RobotId).FirstOrDefault() })
                    .ToListAsync(ct);

                bool Fresh(DateTimeOffset? heartbeat, DateTimeOffset started) => (heartbeat ?? started) >= staleBefore;
                var robots = recordings.Select(r => r.Robot).Concat(segments.Select(s => s.Robot ?? ""))
                    .Where(c => c.Length > 0).Distinct().OrderBy(c => c, StringComparer.Ordinal)
                    .Select(code => new RobotUploadBacklog(
                        code,
                        recordings.Count(r => r.Robot == code && Fresh(r.LastHeartbeatAtUtc, r.StartedAtUtc)),
                        segments.Count(s => s.Robot == code),
                        recordings.Where(r => r.Robot == code).Max(r => r.LastHeartbeatAtUtc)))
                    .ToList();

                return Results.Ok(new UploadBacklogResponse(
                    recordings.Count(r => Fresh(r.LastHeartbeatAtUtc, r.StartedAtUtc)),
                    recordings.Count(r => !Fresh(r.LastHeartbeatAtUtc, r.StartedAtUtc)),
                    segments.Count,
                    robots));
            })
            .AllowAnonymous()
            .AddEndpointFilter<ServiceTokenFilter>()
            .WithName("EvidenceUploadBacklog")
            .WithSummary("Open recordings and segments not uploaded yet, per robot (deploy guard, service token).");
}

internal sealed record RobotUploadBacklog(string RobotCode, int OpenRecordings, int PendingSegments, DateTimeOffset? LastHeartbeatAtUtc);

internal sealed record UploadBacklogResponse(int OpenRecordings, int StaleRecordings, int PendingSegments, IReadOnlyList<RobotUploadBacklog> Robots);

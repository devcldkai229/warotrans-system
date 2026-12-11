using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.Evidence.Enums;
using WaroTrans.Evidence.Persistence;
using WaroTrans.Evidence.Recorder.Services;

namespace WaroTrans.Evidence.Recorder.Features.Admin.ResetJournals;

public sealed record JournalResetResponse(int Journals, int Runs, int Recordings);

/// <summary>
/// Demo reset (Admin), called by the "Reset containers" button after the Host reset: deletes every transport journal
/// with its runs, events, trajectories, route plans, recordings, video segments, media records and annotations. Robot
/// credentials stay, so the robots keep recording. Video files already in storage are not deleted (nothing points at
/// them any more).
/// </summary>
internal static class ResetJournalsEndpoint
{
    // Every evidence table except robot_credentials and the migrations history.
    private const string Truncate = """
        TRUNCATE TABLE evidence.access_audits, evidence.annotations, evidence.camera_recordings, evidence.clock_anchors,
            evidence.continuity_groups, evidence.events, evidence.inbox, evidence.journals, evidence.local_queue_messages,
            evidence.media_assets, evidence.media_processing_jobs, evidence.outbox, evidence.playback_spans,
            evidence.robot_runs, evidence.route_plans, evidence.trajectory_points, evidence.video_segments
        """;

    public static void Map(RouteGroupBuilder group) =>
        group.MapPost("/admin/journals/reset", async (EvidenceDbContext db, AccessAuditWriter audit, CancellationToken ct) =>
            {
                var journals = await db.Journals.CountAsync(ct);
                var runs = await db.Runs.CountAsync(ct);
                var recordings = await db.Recordings.CountAsync(ct);
                await using (var tx = await db.Database.BeginTransactionAsync(ct))
                {
                    await db.Database.ExecuteSqlRawAsync(Truncate, ct);
                    await tx.CommitAsync(ct);
                }

                db.ChangeTracker.Clear();
                audit.Add(AccessAction.RESET, AccessResult.ALLOWED, null,
                    detail: $"journals reset: {journals} journals, {runs} runs, {recordings} recordings deleted");
                await db.SaveChangesAsync(ct);
                return Results.Ok(new JournalResetResponse(journals, runs, recordings));
            })
            .RequireRoles(AppRoles.Admin)
            .WithName("ResetJournals")
            .WithSummary("Demo reset: delete every transport journal and its evidence (robot credentials are kept).");
}

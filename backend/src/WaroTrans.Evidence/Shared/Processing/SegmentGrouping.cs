using WaroTrans.Evidence.Entities;
using WaroTrans.Evidence.Enums;

namespace WaroTrans.Evidence.Processing;

/// <summary>
/// Which continuity group a new segment joins (spec §4.4). Media is only ever stitched inside one group, so a hole in
/// time must start a new group: a gap is shown as a gap during replay, never played over.
/// </summary>
public static class SegmentGrouping
{
    /// <summary>Segments further apart than this do not play back to back.</summary>
    public static readonly TimeSpan MaxJoinGap = TimeSpan.FromSeconds(2);

    /// <summary>A segment starting this much before the previous one ended means the clock jumped back.</summary>
    public static readonly TimeSpan MaxOverlap = TimeSpan.FromSeconds(1);

    /// <summary>
    /// A group is sealed (and transcoded) once it covers this much video while the robot is still recording: with 30 s
    /// segments the trip's video can be watched about a minute behind the robot, and a robot that breaks down mid-trip
    /// leaves at most one chunk unprocessed (see <see cref="StaleOpen"/>). Chunks follow each other with no gap reason,
    /// so the replay plays them back to back and does not report a hole.
    /// </summary>
    public static readonly TimeSpan RollingChunk = TimeSpan.FromSeconds(55);

    /// <summary>Whether a group that now ends with this segment is a full rolling chunk.</summary>
    public static bool IsFullChunk(RecordingContinuityGroup group) =>
        group.CapturedToUtc is { } to && to - group.CapturedFromUtc >= RollingChunk;

    /// <summary>An open group with no new segment for this long: the robot stopped sending (offline, crashed, camera
    /// gone). What did arrive is sealed and processed, so it can be watched without waiting for the trip to end.</summary>
    public static readonly TimeSpan StaleOpen = TimeSpan.FromSeconds(75);

    /// <summary>Whether <paramref name="next"/> must start a new group (a gap, or <paramref name="last"/> is sealed).</summary>
    public static bool StartsNewGroup(RecordingContinuityGroup? last, ContinuityGapReason? reason) =>
        last is null || reason is not null || last.Status != ContinuityGroupStatus.OPEN;

    /// <returns>
    /// Null when <paramref name="next"/> follows <paramref name="lastSegment"/> with no hole (it joins
    /// <paramref name="last"/>, or starts the next chunk when that one is already sealed); otherwise why a new group
    /// starts after a hole.
    /// </returns>
    public static ContinuityGapReason? NewGroupReason(RecordingContinuityGroup? last, VideoSegment? lastSegment, VideoSegment next, int segmentsInLast)
    {
        if (last is null || lastSegment is null)
        {
            return null;
        }

        if (next.BootSessionId != lastSegment.BootSessionId)
        {
            return ContinuityGapReason.REBOOT;
        }

        if (next.SequenceNumber != lastSegment.SequenceNumber + 1)
        {
            return ContinuityGapReason.FRAME_GAP;
        }

        if (next.CapturedFromUtc < lastSegment.CapturedToUtc - MaxOverlap)
        {
            return ContinuityGapReason.CLOCK_UNCERTAIN;
        }

        if (next.CapturedFromUtc - lastSegment.CapturedToUtc > MaxJoinGap)
        {
            return ContinuityGapReason.FRAME_GAP;
        }

        return last.Status == ContinuityGroupStatus.OPEN && segmentsInLast >= RecordingContinuityGroup.MaxSegments
            ? ContinuityGapReason.INPUT_LIMIT
            : null;
    }
}

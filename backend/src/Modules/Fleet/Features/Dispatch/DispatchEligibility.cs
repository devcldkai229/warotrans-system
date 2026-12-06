using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Navigation.Traffic;

namespace WaroTrans.Fleet.Features.Dispatch;

/// <summary>
/// FL-01: decides, for one robot, whether it may take new work and how good a choice it is. Pure: everything it needs
/// is passed in, so the same answer is shown in the UI, stored in the DispatchDecision and enforced by Start.
/// </summary>
public static class DispatchEligibility
{
    public const string BatteryOk = "OK";
    public const string BatteryLowState = "LOW";
    public const string BatteryCritical = "CRITICAL";
    public const string BatteryUnknownState = "UNKNOWN";
    public const string BatteryStaleState = "STALE";

    /// <summary>OK / LOW / CRITICAL / UNKNOWN (never measured) / STALE (measured too long ago).</summary>
    public static string BatteryStateOf(Robot robot, DateTimeOffset now, BatteryOptions battery) =>
        robot.BatteryMeasuredAt is not { } measured ? BatteryUnknownState
        : now - measured > TimeSpan.FromSeconds(battery.StaleSeconds) ? BatteryStaleState
        : robot.BatteryPercent <= battery.CriticalPercent ? BatteryCritical
        : robot.BatteryPercent <= battery.LowPercent ? BatteryLowState
        : BatteryOk;

    /// <summary>The battery level below which this robot takes no new work: its own setting, else the fleet's.</summary>
    public static decimal MinDispatchPercentOf(Robot robot, BatteryOptions battery) =>
        robot.MinDispatchBatteryPercent ?? battery.MinDispatchPercent;

    public static DispatchCandidate Evaluate(
        Robot robot,
        DispatchQuery query,
        DateTimeOffset now,
        DateTimeOffset? lastCommandAt,
        BatteryOptions battery,
        DispatchOptions weights,
        TrafficFootprintOptions? footprint = null,
        bool returningToPark = false,
        string localizationCheck = LocalizationChecks.NotRequired)
    {
        var reasons = new List<string>();
        var notes = new List<string>();
        AddCapacityReasons(robot, query, footprint, reasons, notes);
        if (!robot.IsEnabled) reasons.Add(DispatchReasons.Disabled);
        if (!robot.IsOnline) reasons.Add(DispatchReasons.Offline);
        if (robot.Status == RobotStatus.MAINTENANCE) reasons.Add(DispatchReasons.InMaintenance);
        // FL-08: busy only with its own way to parking (RESERVED / EXECUTING that NAVIGATE): the Job takes it over.
        else if (robot.IsOnline && robot.Status != RobotStatus.AVAILABLE
                 && !(returningToPark && robot.Status is RobotStatus.RESERVED or RobotStatus.EXECUTING)) reasons.Add(DispatchReasons.NotAvailable);
        if (robot.IsOnline && string.Equals(robot.MapVersionCode?.Trim(), "MAPPING", StringComparison.OrdinalIgnoreCase))
        {
            reasons.Add(DispatchReasons.Mapping);
        }
        if (returningToPark) notes.Add("returning_to_park: stops for this Job");
        if (robot.MotionHeld) reasons.Add(DispatchReasons.MotionHeld);
        if (robot.HasActiveManualLease(now)) reasons.Add(DispatchReasons.ManualMode);
        if (robot.CurrentMapVersionId != query.MapVersionId) reasons.Add(DispatchReasons.MapMismatch);
        // What the robot itself reports only counts while it is connected; an older robot that sends no map code is not refused.
        if (robot.IsOnline
            && !string.IsNullOrWhiteSpace(query.MapVersionCode)
            && !string.IsNullOrWhiteSpace(robot.MapVersionCode)
            && !string.Equals(robot.MapVersionCode.Trim(), query.MapVersionCode.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            reasons.Add(DispatchReasons.ReportedMapMismatch);
        }

        if (robot.IsOnline && !string.IsNullOrWhiteSpace(robot.ErrorCode)) reasons.Add(DispatchReasons.Faulted);
        if (robot.LocalizationStatus != LocalizationStatus.LOCALIZED) reasons.Add(DispatchReasons.NotLocalized);
        else if (localizationCheck == LocalizationChecks.Verifying) reasons.Add(DispatchReasons.LocalizationVerifying);
        else if (localizationCheck == LocalizationChecks.Unverified) reasons.Add(DispatchReasons.LocalizationUnverified);
        if (query.BusyRobotIds.Contains(robot.Id)) reasons.Add(DispatchReasons.Busy);
        else if (query.HeldFor?.ContainsKey(robot.Id) == true) reasons.Add(DispatchReasons.ReservedForOther);

        var batteryState = BatteryStateOf(robot, now, battery);
        var known = batteryState is not (BatteryUnknownState or BatteryStaleState);
        switch (batteryState)
        {
            case BatteryUnknownState when !battery.AllowUnknownBatteryDispatch:
                reasons.Add(DispatchReasons.BatteryUnknown);
                break;
            case BatteryStaleState:
                reasons.Add(DispatchReasons.BatteryStale);
                break;
            default:
                if (known && robot.BatteryPercent < MinDispatchPercentOf(robot, battery))
                {
                    reasons.Add(DispatchReasons.BatteryLow);
                }

                break;
        }

        // The way on the map when the caller planned it (null value: no way at all), else the straight line times a
        // detour factor, so a straight figure is never taken for a short real way.
        double? distance = null;
        string? distanceKind = null;
        if (query.PickupX is { } px && query.PickupY is { } py && robot.LocalizationStatus == LocalizationStatus.LOCALIZED)
        {
            if (query.PathMeters is { } paths && paths.TryGetValue(robot.Id, out var path))
            {
                if (path is { } meters)
                {
                    distance = Math.Round(meters, 2);
                    distanceKind = DistanceKinds.Path;
                }
                else
                {
                    reasons.Add(DispatchReasons.NoPathToPickup);
                }
            }
            else
            {
                distance = Math.Round(Math.Sqrt(Math.Pow(robot.PoseX - px, 2) + Math.Pow(robot.PoseY - py, 2))
                                      * Math.Max(1.0, weights.StraightLineDetourFactor), 2);
                distanceKind = DistanceKinds.Straight;
                notes.Add(DispatchReasons.DistanceStraightLine);
            }
        }

        // Idle counts from the end of its last Job; a robot that never ran one, from its last command.
        DateTimeOffset? idleSince = query.LastJobEndedAt is { } ended && ended.TryGetValue(robot.Id, out var end) ? end : lastCommandAt;
        double? idle = idleSince is { } since ? Math.Max(0, (now - since).TotalSeconds) : null;

        // Lower is better. An unknown battery scores as if half full: it is neither rewarded nor punished.
        var soc = known ? (double)robot.BatteryPercent : 50.0;
        var distanceTerm = (distance ?? 0) * weights.DistanceWeight;
        var batteryTerm = (100 - soc) * weights.BatteryWeight;
        var idleTerm = -Math.Min(idle ?? weights.IdleCapSeconds, weights.IdleCapSeconds) / Math.Max(1, weights.IdleCapSeconds) * weights.IdleBonus;
        var score = distanceTerm + batteryTerm + idleTerm;

        return new DispatchCandidate(
            robot.Id,
            robot.Code,
            reasons.Count == 0,
            reasons,
            known ? robot.BatteryPercent : null,
            batteryState,
            distance,
            idle is null ? null : Math.Round(idle.Value),
            Math.Round(score, 3),
            robot.Status.ToString(),
            robot.IsOnline)
        {
            Notes = notes,
            DistanceKind = distanceKind,
            DistanceTerm = Math.Round(distanceTerm, 3),
            BatteryTerm = Math.Round(batteryTerm, 3),
            IdleTerm = Math.Round(idleTerm, 3),
            LocalizationCheck = localizationCheck
        };
    }

    /// <summary>
    /// FL-03. Missing figures do not refuse a robot, because then nothing could run until everything is measured; the
    /// decision records that it was not checked. Traffic reserves one footprint for every robot, so a robot smaller than
    /// it is safe (it just reserves more than it needs) and a larger one is not.
    /// </summary>
    private static void AddCapacityReasons(Robot robot, DispatchQuery query, TrafficFootprintOptions? footprint, List<string> reasons, List<string> notes)
    {
        if (footprint is not null
            && ((robot.LengthM is { } length && length > footprint.LengthMeters) || (robot.WidthM is { } width && width > footprint.WidthMeters)))
        {
            reasons.Add(DispatchReasons.LargerThanTrafficFootprint);
        }

        if (query.ContainerCount is not { } count)
        {
            return;
        }

        // A robot without its own capacity still carries at most the hard cap (RobotLoad).
        if (count > WaroTrans.BuildingBlocks.RobotLoad.EffectiveMaxContainers(robot.MaxContainers))
        {
            reasons.Add(DispatchReasons.ContainerLimitExceeded);
        }

        if (robot.MaxContainers is null)
        {
            notes.Add(DispatchReasons.CapacityUnknown);
        }

        if (query.TotalWeightKg is { } weight && robot.MaxPayloadKg is { } payload)
        {
            if (weight > payload) reasons.Add(DispatchReasons.PayloadExceeded);
        }
        else if (!notes.Contains(DispatchReasons.CapacityUnknown))
        {
            notes.Add(DispatchReasons.CapacityUnknown);
        }
    }

    /// <summary>
    /// Eligible robots first, best score first; equal scores: the one idle longer first (work is shared, not always
    /// given to the first robot code); then the rest, by code.
    /// </summary>
    public static IReadOnlyList<DispatchCandidate> Rank(IEnumerable<DispatchCandidate> candidates) =>
        candidates
            .OrderByDescending(c => c.Eligible)
            .ThenBy(c => c.Eligible ? c.Score : double.MaxValue)
            .ThenByDescending(c => c.Eligible ? c.IdleSeconds ?? 0 : 0)
            .ThenBy(c => c.RobotCode, StringComparer.Ordinal)
            .ToList();
}

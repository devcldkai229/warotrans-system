using WaroTrans.Navigation.Traffic;

namespace WaroTrans.Fleet.Traffic;

public enum TrafficCoordinatorMode
{
    /// <summary>V1 whole-route grants dispatch motion; segmented coordinator observes only.</summary>
    Shadow = 0,
    /// <summary>Segmented coordinator is the sole motion authority (RouteGraph edge grants).</summary>
    Active = 1,
    /// <summary>Stage-3: Nav2 path proposal + spatial/semantic zone/cell grants (no RouteGraph A*).</summary>
    Semantic = 2
}

/// <summary>Configuration under <c>Traffic</c>.</summary>
public sealed class TrafficOptions
{
    public const string SectionName = "Traffic";

    public TrafficCoordinatorMode Mode { get; set; } = TrafficCoordinatorMode.Shadow;

    /// <summary>
    /// Active Mode: compile the lane graph from this map version instead of the Job's / robot's map (a DRAFT clone of
    /// the published map with the same endpoint codes and occupancy, drawn as a connected lane network for the Nav2
    /// Route Server). Null: the Job's own map. The published map's semantic lanes stay untouched for Semantic Mode.
    /// </summary>
    public Guid? RouteGraphMapVersionId { get; set; }

    /// <summary>The map version whose lane graph Active Mode drives on.</summary>
    public Guid GraphMapFor(Guid mapVersionId) => RouteGraphMapVersionId ?? mapVersionId;

    public TrafficFootprintOptions Footprint { get; set; } = new();

    /// <summary>Endpoint code → bay kind. CHARGER/PARK may also come from EndpointType.</summary>
    public Dictionary<string, string> Stations { get; set; } = new(StringComparer.Ordinal);

    public double AgingRate { get; set; } = 0.1;

    public double HysteresisRatio { get; set; } = 0.15;

    public int InboxCapacity { get; set; } = 1024;

    public int EventLogCapacity { get; set; } = 2048;

    public int MaxQueueLengthPerResource { get; set; } = 64;

    public int InboxOfferTimeoutMs { get; set; } = 50;

    /// <summary>Seconds a HUMAN_INTERACTION may wait before ops escalation (hold is kept).</summary>
    public int HumanConfirmTimeoutSec { get; set; } = 300;

    /// <summary>MQTT authority expiresAt horizon for grant/extend/renew (Active Mode).</summary>
    public int AuthorityTtlSec { get; set; } = 30;

    /// <summary>
    /// How often Active Mode re-publishes RENEW_AUTHORITY while a segment is granted.
    /// Must stay below robot <c>authority_loss_timeout_sec</c> (default 3s).
    /// </summary>
    public double AuthorityRenewIntervalSec { get; set; } = 1.5;

    /// <summary>
    /// Localization uncertainty added to the footprint turn radius before a resource counts as physically left
    /// (and around a pose when seeding occupancy). Release is fail-closed: too small releases early.
    /// </summary>
    public double LocalizationMarginMeters { get; set; } = 0.05;

    /// <summary>
    /// Body-to-body gap a step-by-step grant leaves to another robot once this one has stopped (operator 2026-11-26:
    /// 0.20 m). The grant end is that gap + both bodies' half-diagonals + <see cref="StopOvershootMeters"/> from the other
    /// robot's centre, so the robot never stops inside the disc the other one needs to turn on the spot.
    /// </summary>
    public double WaitBodyGapMeters { get; set; } = 0.20;

    /// <summary>How far a robot runs past the end of its grant before the gate has stopped it (lab: ~0.1 m at 0.35 m/s).</summary>
    public double StopOvershootMeters { get; set; } = 0.12;

    /// <summary>
    /// Margin around the body of a robot that stands still (the cells it holds at an endpoint, and its body as an
    /// obstacle to others). Null: <see cref="LocalizationMarginMeters"/>. The footprint already carries its padding; a
    /// robot waiting for a confirmation held a 0.6 x 0.5 m block and closed the way past it (lab 2026-11-23).
    /// </summary>
    public double? StandingMarginMeters { get; set; }

    /// <summary>The margin actually used around a standing robot's body.</summary>
    public double EffectiveStandingMargin => Math.Max(0, StandingMarginMeters ?? LocalizationMarginMeters);

    /// <summary>Telemetry older than this is not trusted to seed or reconcile occupancy.</summary>
    public double PoseMaxAgeSec { get; set; } = 5.0;

    /// <summary>
    /// Robot code → endpoint code where that robot must physically stand when it starts its first Job after this host
    /// started (where the operator placed and localized it). Robots not listed are not checked.
    /// </summary>
    public Dictionary<string, string> RobotHomeEndpoints { get; set; } = new(StringComparer.Ordinal);

    /// <summary>How far (m) a robot's localized pose may be from its home endpoint and still count as being there.</summary>
    public double RobotHomeToleranceMeters { get; set; } = 0.30;

    /// <summary>Directory with Stage-2/3 adapter artifacts (lanes/zones/manifest). Empty = unset.</summary>
    public string SemanticMapDirectory { get; set; } = "";

    /// <summary>
    /// <c>s3://bucket/prefix/</c> of a semantic bundle (a cloud Host has no robot repo on disk). Set: the Host copies
    /// the bundle to a local folder at start and uses it as <see cref="SemanticMapDirectory"/>; a failed copy stops
    /// the start. Region: <see cref="SemanticMapS3Region"/>, else the AWS default.
    /// </summary>
    public string SemanticMapS3Uri { get; set; } = "";
    public string SemanticMapS3Region { get; set; } = "";

    /// <summary>Look-ahead horizon (m) for swept cell reservation.</summary>
    public double SemanticHorizonMeters { get; set; } = 4.0;

    /// <summary>Spatial cell size (m) for dynamic conflict resources.</summary>
    public double SemanticCellSizeMeters { get; set; } = 0.5;

    /// <summary>Sideways drift off the proposed path still covered by the reservation (the robot stops beyond it).</summary>
    public double SemanticPathToleranceMeters { get; set; } = 0.15;

    /// <summary>
    /// Margin (m) beyond the body at which a path counts as entering a single-occupancy zone. Null: the full
    /// reserve radius (body + path tolerance), so a robot merely passing a zone's edge, or parked next to it, holds the
    /// whole zone. Keep it at least the robot gateway's stop margin (0.05 m).
    /// </summary>
    public double? SemanticZoneMarginMeters { get; set; }

    /// <summary>
    /// Endpoints a robot may back off to when breaking a wait-for cycle, besides parking places and <c>EP-QUEUE*</c>
    /// points: codes, comma separated (MAP-ONE: <c>EP-WAIT</c>). Empty: parking places and queue points only.
    /// </summary>
    public string? DeadlockRetreatEndpointCodes { get; set; }

    /// <summary>
    /// "Zones" model: the deadlock breaker also looks ahead (review 2026-12-10, "see the other robot coming and avoid it
    /// before the deadlock"): two robots with work whose paths ahead each run through the other's body, closer than
    /// <see cref="FaceOffLookAheadMeters"/> and closing in, are parted before they stand nose to nose. Off: only robots that
    /// already stopped are parted.
    /// </summary>
    public bool PredictiveFaceOff { get; set; } = true;

    /// <summary>How far ahead (along each robot's path, and centre to centre) <see cref="PredictiveFaceOff"/> looks.</summary>
    public double FaceOffLookAheadMeters { get; set; } = 1.6;

    public IReadOnlySet<string> DeadlockRetreatCodes() =>
        (DeadlockRetreatEndpointCodes ?? string.Empty)
        .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .ToHashSet(StringComparer.Ordinal);

    /// <summary>
    /// Grant a traffic_plan that belongs to no open backend NAVIGATE (an RViz / CLI goal). Off on real robots: only
    /// motion the backend commanded is authorized.
    /// </summary>
    public bool AllowStandaloneSemanticPlans { get; set; }

    /// <summary>
    /// 0: every path sample reserves a disc (the body at any heading plus the path tolerance). Above 0: along a straight
    /// stretch it reserves a rectangle this wide on each side instead, so robots on two lanes side by side do not share
    /// cells. Needs SemanticCellSizeMeters 0.1: cells must be finer than the gap between the two rectangles. The gate
    /// then checks the body at its real heading, so it stops a robot that drifts out of the rectangle.
    /// </summary>
    public double SemanticLaneHalfWidthMeters { get; set; }

    /// <summary>
    /// A plan that conflicts is granted up to the conflict instead of not at all, so a robot drives on and waits just
    /// before the zone or the robot in its way (the gate stops it at the edge of what it holds) rather than where it
    /// happened to be when the conflict appeared, possibly metres away. Off: all or nothing.
    /// </summary>
    public bool SemanticPrefixGrant { get; set; }

    /// <summary>
    /// "Cells" (default): a plan reserves the cells it sweeps. "ZoneChain": on maps whose bundle has a zone partition
    /// (<c>traffic_zones.json</c>) the plan also holds every zone it runs through (one robot per corridor, bay and yard),
    /// the whole plan is granted at once or not at all (no prefix: a robot waits where it stands, which is a stop), a
    /// robot standing still holds the zone it stands in, and a zone is released once the robot has left it.
    /// "Zones" (lab 2026-11-26): occupancy by zone only. A robot holds the traffic zone it is in and the next
    /// <see cref="SemanticZoneLookahead"/> zones on its path, nothing else; cells are only the robot gate's permit (the
    /// cells of those zones), never a conflict between robots. Needs the zone partition like ZoneChain.
    /// </summary>
    public string SemanticResourceModel { get; set; } = "Cells";

    public bool ZoneChainRequested =>
        string.Equals(SemanticResourceModel, "ZoneChain", StringComparison.OrdinalIgnoreCase) || ZonesOnlyRequested;

    public bool ZonesOnlyRequested => string.Equals(SemanticResourceModel, "Zones", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// "Zones" model: at most this many zones past the ones its body is in may be added to a robot's window at once
    /// (a safety cap; the window itself is bounded by <see cref="SemanticZoneRequestMeters"/> and the Transit rule).
    /// </summary>
    public int SemanticZoneLookahead { get; set; } = 4;

    /// <summary>
    /// "Zones" model: a zone ahead is asked for only once the body would touch it within this distance along the path
    /// (braking distance + margin). A corridor (Transit) is the exception: it is taken in one piece, through to the
    /// first zone where the robot may stop, so two robots never meet inside one.
    /// </summary>
    public double SemanticZoneRequestMeters { get; set; } = 0.6;

    /// <summary>
    /// "Zones" model: a zone is not given to a robot when that makes a lock with another driving robot certain (each would
    /// need a zone the other one is in, see <see cref="SafeState"/>); it waits and the other robot goes first. Off: zones
    /// are given as they are free, and a lock is broken after it happened.
    /// </summary>
    public bool SemanticSafeStateCheck { get; set; } = true;

    /// <summary>
    /// Robot code → its own body (length, width, how far the body centre is ahead of the turning centre). Robots not
    /// listed use <see cref="Footprint"/>. RBT-001 0.32 x 0.26 (+0.05), RBT-002 0.27 x 0.24 (lab 2026-11-28).
    /// </summary>
    public Dictionary<string, RobotFootprintOptions> RobotFootprints { get; set; } = new(StringComparer.Ordinal);

    /// <summary>Half length, half width (padding included) and centre offset of a robot's body.</summary>
    public (double HalfLength, double HalfWidth, double CenterOffset) FootprintOf(string? robotCode)
    {
        if (robotCode is not null && RobotFootprints.TryGetValue(robotCode, out var f) && f.LengthMeters > 0 && f.WidthMeters > 0)
        {
            return (f.LengthMeters / 2.0 + Footprint.PaddingMeters, f.WidthMeters / 2.0 + Footprint.PaddingMeters, f.CenterOffsetMeters);
        }

        return (Math.Max(0.01, Footprint.LengthMeters / 2.0 + Footprint.PaddingMeters),
            Math.Max(0.01, Footprint.WidthMeters / 2.0 + Footprint.PaddingMeters), 0.0);
    }

    /// <summary>
    /// Grants wait until this host holds the coordinator lease (one coordinator per map) and has announced its epoch
    /// to the robots. Off for in-process tests; on in every deployed host.
    /// </summary>
    public bool RequireCoordinatorLease { get; set; }

    /// <summary>The one Semantic policy shape both binds (bootstrap and MOVE start) use.</summary>
    public SemanticTrafficPolicy ApplySemanticOverrides(SemanticTrafficPolicy policy) => policy with
    {
        LaneHalfWidthMeters = SemanticLaneHalfWidthMeters,
        HorizonMeters = SemanticHorizonMeters,
        CellSizeMeters = SemanticCellSizeMeters,
        PathToleranceMeters = SemanticPathToleranceMeters,
        ZoneMarginMeters = SemanticZoneMarginMeters,
        ZoneChain = ZoneChainRequested,
        ZonesOnly = ZonesOnlyRequested,
        ZoneLookahead = Math.Max(1, SemanticZoneLookahead),
        ZoneRequestMeters = Math.Max(0.1, SemanticZoneRequestMeters),
        BodyMarginMeters = Math.Max(0, LocalizationMarginMeters),
        FootprintHalfLength = Math.Max(0.01, Footprint.LengthMeters / 2.0 + Footprint.PaddingMeters),
        FootprintHalfWidth = Math.Max(0.01, Footprint.WidthMeters / 2.0 + Footprint.PaddingMeters)
    };

    public IReadOnlyList<TrafficStationMeta> ResolveStationMeta()
    {
        var list = new List<TrafficStationMeta>();
        foreach (var (code, raw) in Stations.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            if (!Enum.TryParse<TrafficStationBayKind>(raw, ignoreCase: true, out var kind))
            {
                kind = TrafficStationBayKind.Unspecified;
            }

            list.Add(new TrafficStationMeta(code, kind));
        }

        return list;
    }
}

/// <summary>One robot's body (<see cref="TrafficOptions.RobotFootprints"/>).</summary>
public sealed class RobotFootprintOptions
{
    public double LengthMeters { get; set; }

    public double WidthMeters { get; set; }

    /// <summary>How far the body centre is ahead of the robot's turning centre (base_footprint); RBT-001: 0.05.</summary>
    public double CenterOffsetMeters { get; set; }
}

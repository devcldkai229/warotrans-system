using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Features.RobotCare;

/// <summary>FL-08. Section "FleetIdle".</summary>
public sealed class FleetIdleOptions
{
    public const string SectionName = "FleetIdle";

    /// <summary>
    /// Off by default: with it on, a robot drives by itself with nobody asking, and RBT-001 has no hardware E-stop. Turn it
    /// on only where that has been judged safe.
    /// </summary>
    public bool AutoReturnToPark { get; set; }

    public int IdleSeconds { get; set; } = 300;

    /// <summary>
    /// More wait points (= queue = recovery points), comma separated, besides the endpoints coded or named as one
    /// (<see cref="Services.WaitPoints"/>). An idle robot goes to the nearest free wait point when every parking place is
    /// taken; with none on the map it stays where it is. A robot already standing on one stays there until a parking
    /// place frees up.
    /// </summary>
    public string FallbackEndpointCodes { get; set; } = "EP-QUEUE-POINT";

    /// <summary>
    /// A robot this close to an endpoint occupies it, whatever the endpoint's own tolerance (0.06 m on MAP-ONE). The lab
    /// measured localization errors of 0.16-0.28 m after a stop: with the tolerance alone a parked robot looked like it was
    /// elsewhere, so a second robot could be sent to its place.
    /// </summary>
    public double OccupiedRadiusMeters { get; set; } = 0.30;

    /// <summary>The robot itself counts as already parked within this distance, so it is not sent to park again and again.</summary>
    public double ParkedRadiusMeters { get; set; } = 0.25;

    /// <summary>
    /// Which queue point serves which goal, <c>GOAL=QUEUE</c> pairs, comma separated (MAP-ONE-V017:
    /// <c>EP-INBOUND=EP-QUEUE-B</c>). A robot whose goal is taken drives to that queue point and waits there, even when
    /// it is farther than a queue point is normally looked for: a dead-end bay (INBOUND) has no room to wait inside, so its
    /// queue stands on the way in, outside the bay. Lab 2026-11-24: without it the second robot wandered off to free floor.
    /// </summary>
    public string GoalQueueEndpoints { get; set; } = string.Empty;

    /// <summary>
    /// Goals at the end of a narrow way (a dead-end bay and the one strip that leads to it), <c>GOAL=minX,minY,maxX,maxY</c>
    /// boxes, separated by <c>;</c> (MAP-ONE-V017: <c>EP-INBOUND=1.10,-1.15,2.65,1.60</c>). Robots take such a goal in
    /// turn: it stays taken while another robot with work is inside the box, and a robot waiting for it waits outside
    /// the box, where it stands when that is clear (lab 2026-11-24: robots met head-on in the INBOUND strip).
    /// </summary>
    public string GoalCorridors { get; set; } = string.Empty;

    /// <summary>Goal endpoint code → its corridor box, from <see cref="GoalCorridors"/>.</summary>
    public IReadOnlyDictionary<string, (double MinX, double MinY, double MaxX, double MaxY)> Corridors()
    {
        var map = new Dictionary<string, (double, double, double, double)>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in (GoalCorridors ?? string.Empty).Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var kv = entry.Split('=', 2, StringSplitOptions.TrimEntries);
            if (kv.Length != 2 || kv[0].Length == 0)
            {
                continue;
            }

            var n = kv[1].Split(',', StringSplitOptions.TrimEntries)
                .Select(v => double.TryParse(v, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : double.NaN)
                .ToArray();
            if (n.Length == 4 && n.All(double.IsFinite) && n[0] < n[2] && n[1] < n[3])
            {
                map.TryAdd(kv[0], (n[0], n[1], n[2], n[3]));
            }
        }

        return map;
    }

    /// <summary>Goal endpoint code → queue endpoint code, from <see cref="GoalQueueEndpoints"/>.</summary>
    public IReadOnlyDictionary<string, string> GoalQueues() =>
        (GoalQueueEndpoints ?? string.Empty)
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(pair => pair.Split('=', 2, StringSplitOptions.TrimEntries))
            .Where(kv => kv.Length == 2 && kv[0].Length > 0 && kv[1].Length > 0)
            .GroupBy(kv => kv[0], StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.First()[1], StringComparer.OrdinalIgnoreCase);

    internal IReadOnlyList<string> FallbackCodes() =>
        (FallbackEndpointCodes ?? string.Empty).Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}

/// <summary>
/// FL-08 / WH-06: Jobs that look after a robot: back to parking, to a charger, through maintenance one robot at a time.
/// Each uses a published workflow, so the steps are the ones an administrator can read. Connecting a charger is confirmed
/// by a person: there is no auto-dock.
/// </summary>
public sealed class RobotCareService(
    WorkflowExecutionDbContext db,
    IJobRuntimeProvisioner provisioner,
    JobExecutionEngine engine,
    IFleetModule fleet,
    INavigationModule navigation,
    IOptions<FleetIdleOptions> idle,
    TimeProvider clock,
    ILogger<RobotCareService> logger,
    WaroTrans.Fleet.Traffic.ISegmentedTrafficCoordinator? traffic = null,
    Services.FreeEndpointSelector? freeEndpoints = null,
    IOptions<WaroTrans.Fleet.Traffic.TrafficOptions>? trafficOptions = null,
    IOptions<WaroTrans.Fleet.Features.Dispatch.BatteryOptions>? battery = null)
{
    /// <summary>Codes configured as wait points (FleetIdle fallback + Traffic deadlock retreat), see <see cref="Services.WaitPoints"/>.</summary>
    private IReadOnlyList<string> WaitPointCodes() =>
        Services.WaitPoints.ConfiguredCodes(idle.Value.FallbackEndpointCodes, trafficOptions?.Value.DeadlockRetreatEndpointCodes);

    /// <summary>A robot waits this long behind an idle robot before that robot is asked to make way.</summary>
    public const double YieldAfterSeconds = 5;

    /// <summary>A robot that made way is not moved again for this long (no ping-pong between two waiting robots).</summary>
    public const double YieldCooldownSeconds = 20; // lab 2026-11-29: was 60

    /// <summary>An idle robot making way stops at least this far from the waiting robot's way (then: the closest such place).</summary>
    public const double MakeWayClearMeters = 0.6;

    /// <summary>How far the idle robot's straight way to its stand-aside place stays from the waiter's planned path.</summary>
    public const double MakeWayPathClearMeters = 0.45;

    private static readonly Dictionary<(Guid Waiter, Guid Blocker), DateTimeOffset> BlockedSince = [];
    private static readonly Dictionary<Guid, DateTimeOffset> LastYield = [];

    /// <summary>
    /// Where an idle robot was last sent to make way, for which waiting robot (sim V030 2026-11-29, K6: sent to
    /// EP-PARKING-A again and again, a way the waiting robot itself blocked; both stood still for good).
    /// </summary>
    private static readonly Dictionary<Guid, (Guid Target, Guid Waiter, DateTimeOffset At)> LastMakeWay = [];

    /// <summary>Make-way targets that did not free the waiting robot: (idle robot, target) → when given up.</summary>
    private static readonly Dictionary<(Guid Robot, Guid Target), DateTimeOffset> FailedMakeWay = [];

    /// <summary>How long a make-way target that did not work is not chosen again for that robot.</summary>
    private const double FailedMakeWaySeconds = 120;

    /// <summary>When a waiting robot's unentered reservation was last freed so an idle robot could make way.</summary>
    private static readonly Dictionary<Guid, DateTimeOffset> LastFreedForYield = [];

    /// <summary>How long a waiting robot gets no new grant after its unentered cells were freed for a robot making way.</summary>
    public const double YieldPassSeconds = 8;
    private static readonly object YieldLock = new();

    public const string ParkWorkflow = "ROBOT_RETURN_TO_PARK";
    public const string ChargeWorkflow = "ROBOT_CHARGING";
    public const string MaintenanceWorkflow = "MAINTENANCE_ALL_ROBOTS";
    public const string MaintenanceKeyPrefix = "maintenance:";
    private const string ParkInput = "parkEndpointId";
    private const string ChargerInput = "chargerEndpointId";
    private const string MaintenanceInput = "maintenanceEndpointId";

    private static readonly JobStatus[] Live =
        [JobStatus.CREATED, JobStatus.QUEUED, JobStatus.ASSIGNED, JobStatus.RUNNING, JobStatus.PAUSED, JobStatus.REASSIGNING, JobStatus.RECOVERY_REQUIRED];

    public async Task<Job> ReturnToParkAsync(Guid robotId, Guid? endpointId, Guid? actor, CancellationToken cancellationToken)
    {
        var robot = await RobotAsync(robotId, cancellationToken);
        // The robot's own home first (Traffic:RobotHomeEndpoints), like an idle robot going back: a robot that ended a Job
        // away from home may only start again from there, so the nearest other parking place would be refused.
        var target = endpointId ?? await FreeHomeAsync(robot, cancellationToken)
            ?? await ChooseFreeEndpointAsync(robot, e => e.EndpointType == EndpointType.PARK, cancellationToken, ParkWorkflow)
            ?? throw new ConflictException("No parking place is free on this map.", "no_free_parking");
        return await RunAsync(robot, ParkWorkflow, ParkInput, target, actor, cancellationToken);
    }

    private async Task<Guid?> FreeHomeAsync(RobotSnapshot robot, CancellationToken cancellationToken)
    {
        var homeCode = trafficOptions?.Value.RobotHomeEndpoints.TryGetValue(robot.Code, out var hc) == true ? hc : null;
        if (homeCode is null) return null;
        var home = (await UsableEndpointsAsync(robot, cancellationToken))
            .FirstOrDefault(e => e.IsEnabled && e.Code == homeCode);
        return home is not null && !(await TakenEndpointsAsync(robot, [home], cancellationToken)).Contains(home.Id) ? home.Id : null;
    }

    /// <summary>
    /// A person plugged the charger in. When the robot's charging Job waits for exactly that, its step is confirmed
    /// (the Job completes); a robot plugged in by hand outside a Job is simply marked CHARGING.
    /// </summary>
    public async Task<RobotChargingSnapshot> PluggedInAsync(Guid robotId, Guid? actor, CancellationToken cancellationToken)
    {
        if (await WaitingForPlugAsync(robotId, cancellationToken) is { } waiting)
        {
            await engine.ConfirmHumanStepAsync(
                waiting.StepId, null, new HumanConfirmationSource(ConfirmationSource.STAFF_APP, actor, Note: "charger plugged in"), cancellationToken);
            return await fleet.GetChargingAsync(robotId, cancellationToken);
        }

        return await fleet.StartChargingAsync(robotId, null, cancellationToken);
    }

    /// <summary>The robot stands at a charger and its charging Job waits for a person to plug it in.</summary>
    public async Task<(Guid StepId, string JobNo)?> WaitingForPlugAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var recent = await fleet.GetRecentJobIdsAsync(robotId, 20, cancellationToken);
        var waiting = await db.JobSteps.AsNoTracking()
            .Where(s => recent.Contains(s.JobTask.JobId)
                        && s.StepType == StepType.HUMAN_INTERACTION
                        && s.Status == JobStepStatus.WAITING
                        && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.Id, s.WorkflowStepId, s.JobTask.Job.JobNo })
            .ToListAsync(cancellationToken);
        var definitionIds = waiting.Select(s => s.WorkflowStepId).Distinct().ToList();
        var plugSteps = (await db.WorkflowSteps.AsNoTracking().Where(w => definitionIds.Contains(w.Id)).ToListAsync(cancellationToken))
            .Where(w => w.Config.OperationCode == nameof(HumanActionCode.CHARGE_CONNECT_CONFIRM))
            .Select(w => w.Id)
            .ToHashSet();

        return waiting.FirstOrDefault(s => plugSteps.Contains(s.WorkflowStepId)) is { } step
            ? (step.Id, step.JobNo)
            : null;
    }

    public async Task<Job> GoToChargerAsync(Guid robotId, Guid? endpointId, Guid? actor, CancellationToken cancellationToken)
    {
        var robot = await RobotAsync(robotId, cancellationToken);
        var target = endpointId ?? await ChooseFreeEndpointAsync(robot, e => e.EndpointType == EndpointType.CHARGER, cancellationToken, ChargeWorkflow)
            ?? throw new ConflictException("No charger is free on this map.", "no_free_charger");
        // One robot at the charger, the other at a queue point away from it (ChargerGuard): idle robots in its fence leave.
        await ClearChargerFenceAsync(robot, target, cancellationToken);
        return await RunAsync(robot, ChargeWorkflow, ChargerInput, target, actor, cancellationToken);
    }

    /// <summary>One Job per robot, never one Job on all of them (rules/12). They run one at a time: see <see cref="RunNextMaintenanceAsync"/>.</summary>
    public async Task<(Guid RunId, IReadOnlyList<Guid> JobIds)> StartMaintenanceRunAsync(
        IReadOnlyList<Guid> robotIds,
        Guid endpointId,
        CancellationToken cancellationToken)
    {
        if (robotIds.Count == 0)
        {
            throw new DomainValidationException("Name at least one robot.", "robot_ids_required");
        }

        var runId = Guid.NewGuid();
        var jobs = new List<Guid>();
        foreach (var robotId in robotIds.Distinct())
        {
            var robot = await RobotAsync(robotId, cancellationToken);
            var workflow = await PublishedWorkflowAsync(MaintenanceWorkflow, cancellationToken);
            jobs.Add(await provisioner.ProvisionRobotJobAsync(
                new RobotJobRequest(
                    robot.WarehouseId,
                    robot.CurrentMapVersionId,
                    workflow,
                    $"{MaintenanceKeyPrefix}{runId:N}:{robotId:N}",
                    new Dictionary<string, JsonElement> { [MaintenanceInput] = JsonSerializer.SerializeToElement(endpointId) }),
                cancellationToken));
        }

        return (runId, jobs);
    }

    /// <summary>
    /// V1 keeps maxConcurrentRobots at 1 (rules/12): the next robot of a run starts once no Job of that run is live. A robot
    /// that cannot start yet says why and is tried again; one that failed does not hold up the others.
    /// </summary>
    public async Task<int> RunNextMaintenanceAsync(CancellationToken cancellationToken)
    {
        var rows = await db.Jobs.AsNoTracking()
            .Where(j => j.ProvisioningKey.StartsWith(MaintenanceKeyPrefix) && Live.Contains(j.Status))
            .Select(j => new { j.Id, j.ProvisioningKey, j.Status, j.CreatedAt, j.BlockingReason })
            .ToListAsync(cancellationToken);

        var started = 0;
        foreach (var run in rows.GroupBy(r => r.ProvisioningKey.Split(':')[1]))
        {
            if (run.Any(r => r.Status != JobStatus.CREATED))
            {
                continue;
            }

            var next = run.OrderBy(r => r.CreatedAt).ThenBy(r => r.ProvisioningKey, StringComparer.Ordinal).First();
            var robotId = Guid.Parse(next.ProvisioningKey.Split(':')[2]);
            try
            {
                await engine.StartAsync(next.Id, robotId, cancellationToken, new JobExecutionEngine.DispatchOverride(null, null, RobotCare: true));
                started++;
            }
            catch (AppException refused)
            {
                db.ChangeTracker.Clear();
                var reason = $"{refused.Code}: {refused.Message}";
                reason = reason.Length > 500 ? reason[..500] : reason;
                if (reason != next.BlockingReason)
                {
                    var job = await db.Jobs.FirstAsync(j => j.Id == next.Id, cancellationToken);
                    job.BlockingReason = reason;
                    await db.SaveChangesAsync(cancellationToken);
                }
            }

            db.ChangeTracker.Clear();
        }

        return started;
    }

    /// <summary>
    /// FL-08: sends robots with nothing to do back to parking, only when turned on, and never while work is waiting: a Job
    /// in the queue is about to need a robot, and sending one away would only delay it.
    /// <para>
    /// This is a Fleet positioning intent, not a ROBOT_RETURN_TO_PARK Job: such a Job holds the robot (one robot per
    /// Job), so a Job arriving while the robot drives to parking could not have it. The intent holds nothing: Dispatch
    /// still offers the robot, and the new Job's first MOVE waits until the parking NAVIGATE is cancelled and traffic is
    /// reconciled. The ROBOT_RETURN_TO_PARK Job stays for an operator who asks for it (<see cref="ReturnToParkAsync"/>).
    /// </para>
    /// </summary>
    /// <summary>
    /// A robot with work waits in traffic behind a robot that has none (parked or left at a shelf): the idle robot makes
    /// way. It drives to a free parking place or queue point, the one farthest from the waiting robot and its goal; its
    /// positioning NAVIGATE yields to any Job it is given meanwhile. On a small map no parking place is off every route,
    /// so an idle robot must never be able to hold up the work.
    /// </summary>
    /// <returns>How many idle robots were sent out of the way.</returns>
    public async Task<int> YieldIdleBlockersAsync(CancellationToken cancellationToken)
    {
        if (traffic is null)
        {
            return 0;
        }

        var now = clock.GetUtcNow();
        var swapped = await AdvanceParkingSwapsAsync(now, cancellationToken);
        var snapshot = await traffic.GetTrafficSnapshotAsync(cancellationToken);
        var pairs = snapshot.Robots
            .Where(r => r.BlockingOwner is not null && r.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None)
            .Select(r => (Waiter: r.RobotId, Blocker: r.BlockingOwner!.Value))
            .Concat(snapshot.Waits.Where(w => w.BlockingOwner is not null).Select(w => (Waiter: w.RobotId, Blocker: w.BlockingOwner!.Value)))
            .Where(p => p.Waiter != p.Blocker)
            .ToList();
        // A robot waiting for its goal (goal queue) is not waiting in traffic: the robot on that goal is named on its MOVE.
        var goalWaits = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE && s.Status == JobStepStatus.WAITING && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => new { s.ResolvedInputs, s.OutputValues })
            .ToListAsync(cancellationToken);
        foreach (var wait in goalWaits)
        {
            if (wait.OutputValues.TryGetValue(Execution.JobExecutionEngine.GoalBlockerKey, out var b) && b.ValueKind == JsonValueKind.String
                && wait.ResolvedInputs.TryGetValue("robotId", out var w) && w.ValueKind == JsonValueKind.String
                && b.GetGuid() != w.GetGuid())
            {
                pairs.Add((w.GetGuid(), b.GetGuid()));
            }
        }

        pairs = pairs.Distinct().ToList();

        List<(Guid Waiter, Guid Blocker)> due;
        lock (YieldLock)
        {
            foreach (var stale in BlockedSince.Keys.Except(pairs).ToList())
            {
                BlockedSince.Remove(stale);
            }

            foreach (var pair in pairs)
            {
                BlockedSince.TryAdd(pair, now);
            }

            due = pairs.Where(p => (now - BlockedSince[p]).TotalSeconds >= YieldAfterSeconds
                                   && (!LastYield.TryGetValue(p.Blocker, out var last) || (now - last).TotalSeconds >= YieldCooldownSeconds))
                .ToList();
        }

        var positioning = await fleet.GetPositioningRobotIdsAsync(cancellationToken);
        var deadlockIds = snapshot.Robots
            .Where(r => r.WaitingReason == WaroTrans.Fleet.Traffic.TrafficWaitingReason.DeadlockRisk)
            .Select(r => r.RobotId)
            .ToHashSet();

        // An idle robot sent to make way is refused (DEADLOCK_RISK): what the waiting robot was granted but has not
        // entered lies across its way out (traffic cells do not know walls: MAP-ONE SHELF-B-2 next to the INBOUND
        // corridor). Free those cells and hold the waiting robot a moment, as a deadlock retreat does, instead of
        // cancelling the move and trying again a minute later.
        foreach (var (waiterId, blockerId) in pairs)
        {
            bool sentByUs;
            bool freedRecently;
            lock (YieldLock)
            {
                sentByUs = LastYield.TryGetValue(blockerId, out var y) && (now - y).TotalSeconds < YieldCooldownSeconds;
                freedRecently = LastFreedForYield.TryGetValue(waiterId, out var f) && (now - f).TotalSeconds < YieldPassSeconds + 2;
            }

            if (!sentByUs || freedRecently || !positioning.Contains(blockerId) || !deadlockIds.Contains(blockerId))
            {
                continue;
            }

            var freed = await traffic.ReleaseUnenteredReservationAsync(waiterId, YieldPassSeconds, "IDLE_YIELD", cancellationToken);
            lock (YieldLock)
            {
                LastFreedForYield[waiterId] = now;
            }

            logger.LogInformation("Robot {Waiter} lets the robot making way for it pass ({Result})", waiterId, freed.Ok ? "freed" : freed.Reason);
        }
        var sent = swapped;
        foreach (var (waiterId, blockerId) in due)
        {
            // Two robots swapping parking places: the swap moves them (AdvanceParkingSwapsAsync).
            if (InParkingSwap(blockerId) || InParkingSwap(waiterId))
            {
                continue;
            }

            var blocker = await fleet.GetRobotAsync(blockerId, cancellationToken);
            var waiter = await fleet.GetRobotAsync(waiterId, cancellationToken);
            if (blocker is null || waiter is null)
            {
                continue;
            }

            // The deadlock breaker is sending this idle robot somewhere else right now: hands off (sim V030 K6).
            if (Execution.JobExecutionEngine.IsIdleRerouted(blockerId, now))
            {
                continue;
            }

            if (positioning.Contains(blockerId))
            {
                // Zones model (lab 2026-11-26): the robot going home holds only the zone it is in, and driving home is
                // what frees that zone for the waiting robot. Cancelling its way home kept RBT-001 standing in ROOM-A
                // for ever while RBT-002 waited at QI for that room. Traffic decides; the trip home goes on.
                bool makingWay;
                lock (YieldLock)
                {
                    makingWay = LastYield.TryGetValue(blockerId, out var y) && (now - y).TotalSeconds < YieldCooldownSeconds;
                }

                // A robot going home in the way of work gives up; one we sent to make way keeps going (freed above).
                // Giving up takes more than one call (CANCEL, then the NAVIGATE ends, then traffic is reconciled): keep
                // calling while it stands in the way, not only while it is DEADLOCK_RISK. After the CANCEL it no longer
                // is, and its intent stayed YIELDING for ever: never "idle", so it never made way (sim V019 2026-11-24).
                var blockerView = snapshot.Robots.FirstOrDefault(r => r.RobotId == blockerId);
                var blockerStill = blockerView is { } bv && bv.Phase != WaroTrans.Fleet.Traffic.TrafficRobotPhase.Authorized;
                // Zones model: a robot driving home keeps going (that frees the zone it is in; cancelling it kept RBT-001
                // standing in ROOM-A, lab 2026-11-26). One that waits itself, for a zone of the robot with work that waits
                // for it, gives up its trip home (sim V029 2026-11-29: going home from QUEUE-B it held EAST-N for good).
                if (trafficOptions?.Value.ZonesOnlyRequested == true
                    && !(blockerView is { WaitingReason: not WaroTrans.Fleet.Traffic.TrafficWaitingReason.None } w && w.BlockingOwner == waiterId))
                {
                    continue;
                }
                if ((deadlockIds.Contains(blockerId) || blockerStill) && !makingWay)
                {
                    await fleet.YieldPositioningAsync(blockerId, Guid.Empty, cancellationToken);
                    logger.LogInformation("Robot {Blocker} positioning intent cancelled: deadlocked with {Waiter}", blocker.Code, waiter.Code);
                }

                continue;
            }

            if (!blocker.IsOnline || !blocker.IsEnabled || blocker.MotionHeld || blocker.InManualMode || blocker.ErrorCode is not null
                || Execution.JobExecutionEngine.InManualRescue(blocker.Id)
                || blocker.LocalizationStatus != LocalizationStatus.LOCALIZED
                || blocker.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > FreshPoseSeconds
                || await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == blockerId && a.EndedAt == null, cancellationToken))
            {
                continue; // busy, lost or held: not an idle robot that can simply move
            }

            // Both robots idle (the waiting one only goes to park): the one in the way parks too, at a free parking place
            // the other is not going to, instead of stepping aside to free floor. In the V024 west room every patch of
            // free floor lay on the other robot's way home, and the two kept making way for each other (sim 2026-11-25,
            // after D1). A parked robot is passed in the narrow band.
            var waiterIdle = !await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == waiterId && a.EndedAt == null, cancellationToken);
            var blockerParkedOn = waiterIdle
                ? (await navigation.GetEndpointsOnMapAsync(blocker.CurrentMapVersionId, cancellationToken))
                    .FirstOrDefault(e => e.EndpointType == EndpointType.PARK && Distance(blocker, e) <= ParkedRadius(e))
                : null;
            if (blockerParkedOn is not null)
            {
                // Both idle and the one in the way already parked (lab V032 2026-12-07 after H1: RBT-001 on EP-PARKING-B
                // held ZONE-EAST-S, RBT-002's only way to EP-PARKING-A; it was "parked" again on the spot it stood on every
                // 20 s and RBT-002 waited for good). Any free parking will do, no robot owns one: the parked robot drives on
                // to the place the other was heading for, the other takes the one it leaves.
                if (await StartParkingSwapAsync(blocker, blockerParkedOn, waiter, now, cancellationToken))
                {
                    sent++;
                }

                continue;
            }

            if (waiterIdle
                && await ChooseFreeEndpointAsync(blocker, e => e.EndpointType == EndpointType.PARK, cancellationToken, ParkWorkflow) is { } parkId
                && await navigation.GetEndpointPoseAsync(parkId, cancellationToken) is { IsEnabled: true } park)
            {
                try
                {
                    await fleet.StartReturnToParkAsync(blockerId, park.Id, park.X, park.Y, park.Yaw, cancellationToken);
                    lock (YieldLock)
                    {
                        LastYield[blockerId] = now;
                    }

                    sent++;
                    logger.LogInformation("Robot {Blocker} (idle) parks at {Park}: {Waiter} is going to park too",
                        blocker.Code, park.Code, waiter.Code);
                }
                catch (AppException refused)
                {
                    logger.LogInformation("Robot {Blocker} cannot park: {Code}", blocker.Code, refused.Code);
                }

                continue;
            }

            // Where the waiting robot is going: the endpoint of its open MOVE, if any.
            var goal = await db.JobSteps.AsNoTracking()
                .Where(s => s.StepType == StepType.MOVE && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING)
                            && s.JobTask.Job.Status == JobStatus.RUNNING && s.TargetEndpointId != null)
                .Select(s => new { s.TargetEndpointId, s.ResolvedInputs })
                .ToListAsync(cancellationToken);
            EndpointPoseSnapshot? goalPose = null;
            foreach (var g in goal)
            {
                if (g.ResolvedInputs.TryGetValue("robotId", out var r) && r.ValueKind == JsonValueKind.String && r.GetGuid() == waiterId)
                {
                    goalPose = await navigation.GetEndpointPoseAsync(g.TargetEndpointId!.Value, cancellationToken);
                    break;
                }
            }

            // Sent before to make way for this same robot and still in its way: that place did not work (its way there was
            // refused, or crossed the waiting robot). Pick another one this time.
            HashSet<Guid> failedTargets;
            lock (YieldLock)
            {
                if (LastMakeWay.TryGetValue(blockerId, out var previous) && previous.Waiter == waiterId)
                {
                    FailedMakeWay[(blockerId, previous.Target)] = now;
                }

                failedTargets = FailedMakeWay
                    .Where(f => f.Key.Robot == blockerId && (now - f.Value).TotalSeconds < FailedMakeWaySeconds)
                    .Select(f => f.Key.Target)
                    .ToHashSet();
            }

            var waitPointCodes = WaitPointCodes();
            // Never into the fence of a charger another robot takes (ChargerGuard).
            var endpoints = await UsableEndpointsAsync(blocker, cancellationToken);
            var others = (await fleet.GetDispatchCandidatesAsync(blocker.CurrentMapVersionId, cancellationToken))
                .Where(r => r.Id != blockerId && r.LocalizationStatus == LocalizationStatus.LOCALIZED)
                .ToList();
            var targets = await fleet.GetPositioningTargetsAsync(blocker.CurrentMapVersionId, cancellationToken);
            double Away(EndpointPoseWithType e)
            {
                var d = Math.Sqrt(Math.Pow(e.X - waiter.PoseX, 2) + Math.Pow(e.Y - waiter.PoseY, 2));
                if (goalPose is not null)
                {
                    d = Math.Min(d, Math.Sqrt(Math.Pow(e.X - goalPose.X, 2) + Math.Pow(e.Y - goalPose.Y, 2)));
                    d = Math.Min(d, DistanceToSegment(e.X, e.Y, waiter.PoseX, waiter.PoseY, goalPose.X, goalPose.Y));
                }

                return d;
            }

            // Off the way the waiting robot planned (what traffic holds it to), else it would only block it further on.
            var waiterPath = snapshot.Robots.FirstOrDefault(r => r.RobotId == waiterId) is { ProposedPath.IsDefaultOrEmpty: false } view
                ? view.ProposedPath.Select(p => (p.X, p.Y)).ToList()
                : [];
            bool OffItsPath(EndpointPoseWithType e) =>
                waiterPath.All(p => Math.Sqrt(Math.Pow(e.X - p.X, 2) + Math.Pow(e.Y - p.Y, 2)) >= Execution.JobExecutionEngine.PathClearanceMeters);
            var headedTo = await db.JobSteps.AsNoTracking()
                .Where(s => s.StepType == StepType.MOVE && s.TargetEndpointId != null
                            && (s.Status == JobStepStatus.EXECUTING || s.Status == JobStepStatus.WAITING || s.Status == JobStepStatus.READY)
                            && s.JobTask.Job.Status == JobStatus.RUNNING)
                .Select(s => s.TargetEndpointId!.Value)
                .ToListAsync(cancellationToken);
            // Its own way there must not pass the waiting robot (sim 2026-11-24: the closest place, PARKING-A, lay
            // behind the waiting robot; driving there through it locked both).
            // Never closer than they already are: when the two stand 0.44 m apart every way starts within 0.6 m of the
            // waiter, and nothing was ever "clear" (lab 2026-11-23: RBT-001 at SHELF-C-1 under RBT-002 going home).
            var apart = Math.Sqrt(Math.Pow(waiter.PoseX - blocker.PoseX, 2) + Math.Pow(waiter.PoseY - blocker.PoseY, 2));
            bool RouteClear(EndpointPoseWithType e) =>
                DistanceToSegment(waiter.PoseX, waiter.PoseY, blocker.PoseX, blocker.PoseY, e.X, e.Y)
                >= Math.Min(MakeWayClearMeters, apart - 0.02);
            // Nor cross the way the waiting robot planned further on (sim V019 2026-11-24, B<->C crossing: the idle robot at
            // C-1 was sent to a place whose straight way out cut the waiter's path; each then waited for the other's cells).
            // Path points next to the idle robot are left out: it stands on that path, which is why it has to move.
            bool CrossesItsPath(EndpointPoseWithType e) => waiterPath
                .Where(p => Math.Sqrt(Math.Pow(p.X - blocker.PoseX, 2) + Math.Pow(p.Y - blocker.PoseY, 2)) > MakeWayClearMeters)
                .Any(p => DistanceToSegment(p.X, p.Y, blocker.PoseX, blocker.PoseY, e.X, e.Y) < MakeWayPathClearMeters);
            var clearOfOthers = await ClearOfOthersAsync(blocker, cancellationToken);
            EndpointPoseWithType? Pick(IEnumerable<EndpointPoseWithType> pool) => pool
                .Where(RouteClear)
                .Where(e => clearOfOthers(e.X, e.Y))
                .Where(e => Math.Sqrt(Math.Pow(e.X - blocker.PoseX, 2) + Math.Pow(e.Y - blocker.PoseY, 2)) > 0.5
                            && !targets.Contains(e.Id)
                            && !failedTargets.Contains(e.Id)
                            && others.All(o => Math.Sqrt(Math.Pow(e.X - o.PoseX, 2) + Math.Pow(e.Y - o.PoseY, 2)) > OccupiedRadius(e)))
                .OrderByDescending(e => OffItsPath(e))
                .ThenByDescending(e => !CrossesItsPath(e))
                // Clear enough of the waiting robot, then the CLOSEST such place: lab 2026-11-24 an idle robot at
                // PARKING-B was sent to the farthest endpoint (EP-SHELF-A-2, 3 m) to let the other one leave PARKING-A.
                .ThenByDescending(e => Away(e) >= MakeWayClearMeters)
                .ThenBy(e => Math.Sqrt(Math.Pow(e.X - blocker.PoseX, 2) + Math.Pow(e.Y - blocker.PoseY, 2)))
                .FirstOrDefault();
            // A parking place or wait point first; on a map with too few, any free endpoint off the waiting robot's way
            // that no live Job is headed to (a charger never).
            var standAside = endpoints.Where(e => Services.WaitPoints.IsStandAside(e, waitPointCodes)).ToList();
            // The traffic's own test, not a distance: the body standing at the endpoint takes none of the cells the waiting
            // robot's whole planned path needs (sim V019 2026-11-24: EP-OUTBOUND was 0.7 m from that path, "on it" by
            // the 0.8 m rule, yet clear of every cell it needs; the idle robot at SHELF-C-1 then had nowhere to go).
            var waiterWay = PolicyFor(blocker.CurrentMapVersionId) is { } wayPolicy
                            && snapshot.Robots.FirstOrDefault(r => r.RobotId == waiterId) is { ProposedPath.IsDefaultOrEmpty: false } wv
                ? (Policy: wayPolicy, Cells: WaroTrans.Fleet.Traffic.SemanticReservation.WholePathResources(wayPolicy, wv.ProposedPath))
                : default;
            bool OffItsWay(EndpointPoseWithType e)
            {
                if (waiterWay.Policy is null)
                {
                    return false;
                }

                // Not a bay next to a keep-out: the NAVIGATE there has no tolerance, so the gateway docks (run-in) and
                // its plan came within reach of the keep-out ring (KEEPOUT_VIOLATION for ever, lab 2026-11-23 SHELF-B).
                if (!waiterWay.Policy.KeepoutZones.IsDefaultOrEmpty
                    && waiterWay.Policy.KeepoutZones.Any(z => WaroTrans.Fleet.Traffic.SemanticReservation.DiscHitsZone(e.X, e.Y, 0.8, z.Ring)))
                {
                    return false;
                }

                var body = new HashSet<string>(StringComparer.Ordinal);
                WaroTrans.Fleet.Traffic.SemanticReservation.StandingCells(
                    waiterWay.Policy, e.X, e.Y, e.Yaw, trafficOptions!.Value.EffectiveStandingMargin, body);
                return !body.Overlaps(waiterWay.Cells);
            }

            // Every place a live Job still goes to, not only its current step (lab 2026-11-25 V024: the idle RBT-002 at
            // PARKING-B made way for RBT-001 going to INBOUND by driving to EP-SHELF-A-1, the shelf RBT-001 went to next).
            var laterTargets = (await db.JobSteps.AsNoTracking()
                    .Where(s => s.StepType == StepType.MOVE && s.TargetEndpointId != null
                                && s.Status != JobStepStatus.COMPLETED && s.Status != JobStepStatus.SKIPPED
                                && s.Status != JobStepStatus.FAILED && s.Status != JobStepStatus.CANCELLED
                                && s.JobTask.Job.Status != JobStatus.COMPLETED && s.JobTask.Job.Status != JobStatus.FAILED
                                && s.JobTask.Job.Status != JobStatus.CANCELLED)
                    .Select(s => s.TargetEndpointId!.Value)
                    .ToListAsync(cancellationToken))
                .ToHashSet();
            // A robot stands aside only at a parking place or wait point; free floor next; a bay or any other endpoint
            // only as the very last resort, and never one a Job still goes to.
            var target = Pick(standAside.Where(OffItsPath))
                         ?? Pick(standAside.Where(e => !laterTargets.Contains(e.Id) && OffItsWay(e)));
            var lastResort = Pick(standAside.Where(e => !laterTargets.Contains(e.Id)))
                             ?? Pick(endpoints.Where(e => e.IsEnabled && e.EndpointType != EndpointType.CHARGER && !standAside.Contains(e)
                                                          && !headedTo.Contains(e.Id) && !laterTargets.Contains(e.Id)
                                                          && (OffItsPath(e) || OffItsWay(e))))
                             // Nothing else: a place a Job goes to only LATER (not where any robot is heading now). Standing in
                             // the way for good is worse; it makes way again when that Job gets there. Sim V030 2026-11-29
                             // (C16): idle R1 parked in front of PARKING-B, every other place "on the way", R2 never left.
                             ?? Pick(endpoints.Where(e => e.IsEnabled && e.EndpointType != EndpointType.CHARGER && !standAside.Contains(e)
                                                          && !headedTo.Contains(e.Id) && (OffItsPath(e) || OffItsWay(e))));
            // Any free place beats standing in the way of a robot with work (the cooldown stops ping-pong).
            if (target is null || Away(target) <= 0.30)
            {
                // No endpoint fits: free floor close by, off the waiter's whole planned path (sim V019 2026-11-24: an idle
                // robot at SHELF-C-1 stood on the way to INBOUND; every parking place lay behind the waiting robot).
                // Its way there too, not only the place, as for the endpoints above: prod 2026-12-23 11:19, RBT-002 left
                // EP-PARKING-A for a spot on the far side of EAST-N, the zone RBT-001 stood in. It got 0.3 m out of its
                // slot, stopped askew in front of RBT-001, and what had been room to pass was none.
                if (await YieldSpotAsync(blocker, waiterId, snapshot, cancellationToken) is { } spot && clearOfOthers(spot.X, spot.Y))
                {
                    try
                    {
                        // No endpoint: a fresh id keeps the "one robot per target" rule of positioning intents.
                        await fleet.StartReturnToParkAsync(blockerId, Guid.NewGuid(), spot.X, spot.Y, spot.Yaw, cancellationToken);
                        lock (YieldLock)
                        {
                            LastYield[blockerId] = now;
                        }

                        sent++;
                        logger.LogInformation(
                            "Robot {Blocker} (idle) makes way for {Waiter}: going to free floor ({X:F2}, {Y:F2})",
                            blocker.Code, waiter.Code, spot.X, spot.Y);
                    }
                    catch (AppException refused)
                    {
                        logger.LogInformation("Robot {Blocker} cannot make way for {Waiter}: {Code}", blocker.Code, waiter.Code, refused.Code);
                    }

                    continue;
                }

                if (lastResort is not null && Away(lastResort) > 0.30)
                {
                    target = lastResort;
                }
            }

            if (target is null || Away(target) <= 0.30)
            {
                var why = string.Join("; ", endpoints.Where(e => e.IsEnabled && e.EndpointType != EndpointType.CHARGER).Select(e =>
                    $"{e.Code}:{(RouteClear(e) ? "" : "route ")}{(OffItsPath(e) ? "" : "onpath ")}{(targets.Contains(e.Id) ? "target " : "")}"
                    + $"{(headedTo.Contains(e.Id) ? "headed " : "")}{(Math.Sqrt(Math.Pow(e.X - blocker.PoseX, 2) + Math.Pow(e.Y - blocker.PoseY, 2)) > 0.5 ? "" : "here ")}"
                    + $"{(others.All(o => Math.Sqrt(Math.Pow(e.X - o.PoseX, 2) + Math.Pow(e.Y - o.PoseY, 2)) > OccupiedRadius(e)) ? "" : "taken ")}away={Away(e):F2}"));
                logger.LogInformation("Robot {Blocker} is in the way of {Waiter} but has nowhere better to go ({Why})", blocker.Code, waiter.Code, why);
                continue;
            }

            var pose = await navigation.GetEndpointPoseAsync(target.Id, cancellationToken);
            if (pose is not { IsEnabled: true })
            {
                continue;
            }

            try
            {
                await fleet.StartReturnToParkAsync(blockerId, pose.Id, pose.X, pose.Y, pose.Yaw, cancellationToken);
                lock (YieldLock)
                {
                    LastYield[blockerId] = now;
                    LastMakeWay[blockerId] = (pose.Id, waiterId, now);
                }

                sent++;
                logger.LogInformation(
                    "Robot {Blocker} (idle) makes way for {Waiter}: going to {Endpoint}", blocker.Code, waiter.Code, pose.Code);
            }
            catch (AppException refused)
            {
                logger.LogInformation("Robot {Blocker} cannot make way for {Waiter}: {Code}", blocker.Code, waiter.Code, refused.Code);
            }
        }

        return sent;
    }

    private static double DistanceToSegment(double px, double py, double ax, double ay, double bx, double by)
    {
        var vx = bx - ax;
        var vy = by - ay;
        var len = vx * vx + vy * vy;
        var t = len <= 0 ? 0 : Math.Clamp(((px - ax) * vx + (py - ay) * vy) / len, 0, 1);
        return Math.Sqrt(Math.Pow(px - (ax + t * vx), 2) + Math.Pow(py - (ay + t * vy), 2));
    }

    /// <summary>Robots sent for the cargo of an open payload-recovery case (on their way or waiting to be loaded).</summary>
    private async Task<HashSet<Guid>> RescuerRobotIdsAsync(CancellationToken cancellationToken) =>
        (await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.Status == JobRecoveryStatuses.TargetAssigned && c.ToRobotId != null)
            .Select(c => c.ToRobotId!.Value)
            .ToListAsync(cancellationToken))
        .ToHashSet();

    public async Task<int> ReturnIdleRobotsAsync(CancellationToken cancellationToken)
    {
        // Intents end with their NAVIGATE; close them whether auto-return is on or not.
        await fleet.SettlePositioningAsync(cancellationToken);

        if (!idle.Value.AutoReturnToPark)
        {
            return 0;
        }

        // N1: a robot below its dispatch minimum takes no work, so it charges even while work waits in the queue.
        var charging = await SendLowBatteryRobotsToChargeAsync(cancellationToken);
        if (await db.Jobs.AsNoTracking().AnyAsync(j => j.Status == JobStatus.QUEUED, cancellationToken))
        {
            return charging;
        }

        var now = clock.GetUtcNow();
        var positioning = await fleet.GetPositioningRobotIdsAsync(cancellationToken);
        // A robot in the way of one with work makes way first (MakeWayAsync), and goes home once nobody waits for it:
        // sent home through the waiting robot it was refused (DEADLOCK_RISK), cancelled, sent again, for ever (sim V019
        // 2026-11-24, SHELF-C-1 -> PARKING-B behind the robot heading for INBOUND).
        var blocking = new HashSet<Guid>();
        if (traffic is not null)
        {
            var snap = await traffic.GetTrafficSnapshotAsync(cancellationToken);
            blocking.UnionWith(snap.Robots
                .Where(r => r.BlockingOwner is not null && r.WaitingReason != WaroTrans.Fleet.Traffic.TrafficWaitingReason.None)
                .Select(r => r.BlockingOwner!.Value));
            blocking.UnionWith(snap.Waits.Where(w => w.BlockingOwner is not null).Select(w => w.BlockingOwner!.Value));
        }

        // A second robot sent for a failed robot's cargo waits at the transfer point for people to load it: it is not idle
        // (lab 2026-11-29: RBT-001 arrived at EP-QUEUE-B, was sent home, and the transfer was refused "not available").
        var rescuers = await RescuerRobotIdsAsync(cancellationToken);
        var sent = 0;
        foreach (var candidate in await fleet.GetIdleRobotsAsync(cancellationToken))
        {
            var robot = candidate.Robot;
            if (rescuers.Contains(robot.Id) || Execution.JobExecutionEngine.InManualRescue(robot.Id))
            {
                continue;
            }

            var quietSince = candidate.LastCommandAt;
            bool madeWayRecently;
            lock (YieldLock)
            {
                madeWayRecently = LastYield.TryGetValue(robot.Id, out var y) && (now - y).TotalSeconds < 15;
            }

            // In the fence of a charger another robot takes (on its way there or at it): it leaves at once, no idle wait
            // (ChargerGuard, operator rule 2026-12-14), and only to a place outside the fence.
            var chargers = await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, robot.CurrentMapVersionId, cancellationToken);
            var fence = Services.ChargerGuard.FenceAt(robot.PoseX, robot.PoseY, chargers, robot.Id);
            if (fence is null)
            {
                FenceSettled(robot.Id, false, now);
            }
            if (blocking.Contains(robot.Id) || madeWayRecently || InParkingSwap(robot.Id)
                || Execution.JobExecutionEngine.IsIdleRerouted(robot.Id, now)
                || Execution.JobExecutionEngine.IsRescuerCalledBack(robot.Id, now)
                || positioning.Contains(robot.Id)
                || (fence is null && quietSince is { } last && (now - last).TotalSeconds < idle.Value.IdleSeconds)
                // Its pose decides the nearest free place and what traffic reserves: no guess from a stale or lost pose.
                || robot.LocalizationStatus != LocalizationStatus.LOCALIZED
                || robot.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > FreshPoseSeconds)
            {
                continue;
            }

            var holdsJob = await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == robot.Id && a.EndedAt == null, cancellationToken);
            var allEndpoints = await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken);
            var endpoints = Services.ChargerGuard.Usable(allEndpoints, chargers, robot.Id);
            // Any parking place is the robot's (operator 2026-12-07: "whichever parking is free, no fighting over it"):
            // standing on one, it is parked. Traffic:RobotHomeEndpoints only says where it was put after a Host start.
            var onPark = allEndpoints.Where(e => e.EndpointType == EndpointType.PARK && Distance(robot, e) <= ParkedRadius(e)).ToList();
            if (holdsJob || (onPark.Count > 0 && fence is null))
            {
                FenceSettled(robot.Id, false, now);
                continue;
            }

            // Parked and fenced: it leaves only when the charger stays taken (B6, "don't rush"), not for a robot passing by.
            // Not while the other robot is still on its way there either: the only way out is the way that robot comes in by, and
            // the two met nose to nose (sim 2026-12-23). Parked, it is driven past; it leaves once the other one is at the charger,
            // or stands still short of it (not enough room to get past).
            if (onPark.Count > 0
                && !FenceSettled(robot.Id, await StandsAtChargerAsync(fence!, cancellationToken)
                                           || Execution.JobExecutionEngine.StillForSeconds(fence!.RobotId, now) >= 2, now))
            {
                continue;
            }

            if (fence is not null)
            {
                logger.LogInformation("Robot {RobotCode} stands in the fence of {Charger}, which another robot takes: it waits at a place away from it",
                    robot.Code, fence.ChargerCode);
            }

            // A free parking place, one whose way is clear of the zones other robots hold first, then the nearest; when all
            // are taken, a wait point (= queue = recovery point), unless the robot already stands on one. Two idle robots
            // that still end up in each other's way swap places (StartParkingSwapAsync).
            var target = await FreeReachableParkAsync(robot, endpoints, cancellationToken);
            if (target is null)
            {
                var atFallback = fence is null && endpoints.Any(e => IsRecoveryPoint(e) && Distance(robot, e) <= ParkedRadius(e));
                target = atFallback
                    ? null
                    : await ChooseFreeEndpointAsync(robot, IsRecoveryPoint, cancellationToken);
                if (target is not null)
                {
                    logger.LogInformation("Robot {RobotCode}: every parking place is taken, going to the fallback endpoint", robot.Code);
                }
            }

            var pose = target is { } id ? await navigation.GetEndpointPoseAsync(id, cancellationToken) : null;
            if (pose is not { IsEnabled: true })
            {
                logger.LogInformation("Robot {RobotCode} stays where it is: no free parking place or fallback endpoint", robot.Code);
                continue;
            }

            try
            {
                await fleet.StartReturnToParkAsync(robot.Id, pose.Id, pose.X, pose.Y, pose.Yaw, cancellationToken);
                sent++;
            }
            catch (AppException refused)
            {
                logger.LogInformation("Robot {RobotCode} stays where it is: {Code}", robot.Code, refused.Code);
            }
        }

        return sent + charging;
    }

    /// <summary>
    /// N1: an idle robot whose battery is below its dispatch minimum (per robot, else Fleet:Battery:MinDispatchPercent) gets
    /// no new work; left where it is it would stay useless. It is sent to a free charger (ROBOT_CHARGING workflow: a person
    /// confirms the plug). Only with FleetIdle:AutoReturnToPark on, like every drive nobody asked for; with it off the
    /// Administrators already get RobotBatteryLow. A robot already at a charger, charging, holding a Job or under manual
    /// control is left alone; no free charger: it stays (parking logic still applies) and is tried again next round.
    /// </summary>
    private async Task<int> SendLowBatteryRobotsToChargeAsync(CancellationToken cancellationToken)
    {
        if (battery?.Value is not { } options)
        {
            return 0;
        }

        var now = clock.GetUtcNow();
        var positioning = await fleet.GetPositioningRobotIdsAsync(cancellationToken);
        var sent = 0;
        foreach (var candidate in await fleet.GetIdleRobotsAsync(cancellationToken))
        {
            var robot = candidate.Robot;
            var minimum = robot.MinDispatchBatteryPercent ?? options.MinDispatchPercent;
            if (robot.Status is RobotStatus.CHARGING or RobotStatus.MAINTENANCE
                || robot.InManualMode || robot.MotionHeld || positioning.Contains(robot.Id) || Execution.JobExecutionEngine.InManualRescue(robot.Id)
                || robot.BatteryPercent is not { } percent || percent >= minimum
                || robot.BatteryMeasuredAt is not { } measured || (now - measured).TotalSeconds > options.StaleSeconds
                || robot.LocalizationStatus != LocalizationStatus.LOCALIZED
                || robot.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > FreshPoseSeconds
                || await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == robot.Id && a.EndedAt == null, cancellationToken))
            {
                continue;
            }

            var endpoints = await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken);
            if (endpoints.Any(e => e.EndpointType == EndpointType.CHARGER && Distance(robot, e) <= ParkedRadius(e)))
            {
                continue;
            }

            // One robot at the charger, the other at a queue point away from it (ChargerGuard): idle robots in the
            // charger's fence are sent out first, and this robot goes once nobody else stands there.
            var charger = await ChooseFreeEndpointAsync(robot, e => e.EndpointType == EndpointType.CHARGER, cancellationToken, ChargeWorkflow);
            if (charger is { } chargerId && await ClearChargerFenceAsync(robot, chargerId, cancellationToken) is { Count: > 0 } stillThere)
            {
                logger.LogInformation("Robot {RobotCode} waits to go to charge: {Others} still stand(s) next to the charger",
                    robot.Code, string.Join(", ", stillThere));
                continue;
            }

            try
            {
                var job = await GoToChargerAsync(robot.Id, charger, null, cancellationToken);
                sent++;
                logger.LogWarning("Robot {RobotCode} battery {Percent:F0} % is below its dispatch minimum {Minimum:F0} %: sent to charge ({JobNo})",
                    robot.Code, percent, minimum, job.JobNo);
            }
            catch (AppException refused)
            {
                logger.LogInformation("Robot {RobotCode} battery {Percent:F0} % needs charging but was not sent: {Code}", robot.Code, percent, refused.Code);
            }
        }

        return sent;
    }

    /// <summary>Telemetry older than this does not count as knowing where the robot is.</summary>
    private const double FreshPoseSeconds = 10;

    // ------------------------------------------------------------------ TRN-03 cancellation destinations

    /// <summary>
    /// Wait = Queue = Recovery Point: an enabled, non-charger endpoint named or coded as one (EP-QUEUE*, EP-WAIT*,
    /// EP-RECOVERY*, "wait" / "queue" / "recovery" in its name) or listed in FleetIdle:FallbackEndpointCodes or
    /// Traffic:DeadlockRetreatEndpointCodes. The same rule decides where robots make way and back off (WaitPoints).
    /// </summary>
    public bool IsRecoveryPoint(EndpointPoseWithType e) => Services.WaitPoints.Is(e, WaitPointCodes());

    /// <summary>The recovery points on the robot's map, free ones first, nearest first.</summary>
    public async Task<IReadOnlyList<RecoveryPointView>> RecoveryPointsAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var robot = await RobotAsync(robotId, cancellationToken);
        var endpoints = (await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken))
            .Where(IsRecoveryPoint)
            .ToList();
        if (endpoints.Count == 0)
        {
            return [];
        }

        var taken = await TakenEndpointsAsync(robot, endpoints, cancellationToken);
        var known = robot.LocalizationStatus == LocalizationStatus.LOCALIZED;
        return endpoints
            .Select(e => new RecoveryPointView(e.Id, e.Code, e.Name, !taken.Contains(e.Id), known ? Math.Round(Distance(robot, e), 2) : null))
            .OrderByDescending(p => p.Free)
            .ThenBy(p => p.DistanceMeters ?? double.MaxValue)
            .ThenBy(p => p.Code, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// After a cancellation: to a free parking place (or, with <paramref name="allowWaitPoint"/>, the nearer of a free
    /// parking place and a free wait point). Uses a positioning intent, so a new Job takes the robot over at once.
    /// Never sends a robot that is offline, held, lost, in manual mode, still on a Job or already parked.
    /// </summary>
    public async Task<RobotDestinationResult> SendAfterCancelAsync(Guid robotId, bool allowWaitPoint, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
        if (robot is null)
        {
            return new RobotDestinationResult(RobotDestinationResult.Skipped, null, "robot_not_found");
        }

        if (!robot.IsEnabled || robot.InManualMode)
        {
            return new RobotDestinationResult(RobotDestinationResult.Skipped, null, robot.InManualMode ? "robot_in_manual_mode" : "robot_disabled");
        }

        var now = clock.GetUtcNow();
        if (!robot.IsOnline)
        {
            return new RobotDestinationResult(RobotDestinationResult.Retry, null, "robot_offline");
        }

        if (robot.MotionHeld)
        {
            return new RobotDestinationResult(RobotDestinationResult.Retry, null, "robot_motion_held");
        }

        if (robot.LocalizationStatus != LocalizationStatus.LOCALIZED
            || robot.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > FreshPoseSeconds)
        {
            return new RobotDestinationResult(RobotDestinationResult.Retry, null, "robot_not_localized");
        }

        var liveJobIds = await db.Jobs.AsNoTracking().Where(j => Live.Contains(j.Status)).Select(j => j.Id).ToListAsync(cancellationToken);
        var onJob = await db.JobRobotAssignments.AsNoTracking()
            .AnyAsync(a => a.RobotId == robotId && a.EndedAt == null && liveJobIds.Contains(a.JobId), cancellationToken);
        if (onJob)
        {
            return new RobotDestinationResult(RobotDestinationResult.NotNeeded, null, "robot_on_another_job");
        }

        if ((await fleet.GetPositioningRobotIdsAsync(cancellationToken)).Contains(robotId))
        {
            return new RobotDestinationResult(RobotDestinationResult.NotNeeded, null, "robot_already_positioning");
        }

        var endpoints = await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken);
        if (endpoints.FirstOrDefault(e => e.EndpointType == EndpointType.PARK && Distance(robot, e) <= ParkedRadius(e)) is { } parked)
        {
            return new RobotDestinationResult(RobotDestinationResult.NotNeeded, parked.Code, "already_parked");
        }

        // Never into the fence of a charger another robot takes (ChargerGuard); "already parked" above still counts there
        // (the idle return sends it out of the fence).
        endpoints = Services.ChargerGuard.Usable(
            endpoints, await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, robot.CurrentMapVersionId, cancellationToken), robot.Id);

        // The robot's own home (Traffic:RobotHomeEndpoints) is its parking place whatever its endpoint type: MAP-ONE-V013
        // EP-PARKING-B is a WAYPOINT, so RBT-002 standing on it after a cancel was "not parked" and drove off to EP-WAIT
        // on its own (2026-11-22). Standing there: nothing to do; elsewhere: home first, if it is free.
        var homeCode = trafficOptions?.Value.RobotHomeEndpoints.TryGetValue(robot.Code, out var hc) == true ? hc : null;
        var home = homeCode is null ? null : endpoints.FirstOrDefault(e => e.IsEnabled && e.Code == homeCode);
        if (home is not null && Distance(robot, home) <= ParkedRadius(home))
        {
            return new RobotDestinationResult(RobotDestinationResult.NotNeeded, home.Code, "already_home");
        }

        Guid? target;
        if (home is not null && !(await TakenEndpointsAsync(robot, [home], cancellationToken)).Contains(home.Id))
        {
            target = home.Id;
        }
        else
        if (allowWaitPoint)
        {
            var candidates = endpoints.Where(e => e.IsEnabled && (e.EndpointType == EndpointType.PARK || IsRecoveryPoint(e))).ToList();
            if (candidates.FirstOrDefault(e => IsRecoveryPoint(e) && Distance(robot, e) <= ParkedRadius(e)) is { } waiting)
            {
                return new RobotDestinationResult(RobotDestinationResult.NotNeeded, waiting.Code, "already_at_wait_point");
            }

            var taken = await TakenEndpointsAsync(robot, candidates, cancellationToken);
            var clear = await ClearOfOthersAsync(robot, cancellationToken);
            // Nearest first, but a way clear of the zones other robots hold before any other (sim V030 K6).
            target = candidates.Where(e => !taken.Contains(e.Id))
                .OrderByDescending(e => clear(e.X, e.Y))
                .ThenBy(e => Distance(robot, e))
                .Select(e => (Guid?)e.Id).FirstOrDefault();
        }
        else
        {
            target = await ChooseFreeEndpointAsync(robot, e => e.EndpointType == EndpointType.PARK, cancellationToken, ParkWorkflow);
            if (target is null)
            {
                if (endpoints.Where(IsRecoveryPoint).FirstOrDefault(e => Distance(robot, e) <= ParkedRadius(e)) is { } waiting)
                {
                    return new RobotDestinationResult(RobotDestinationResult.NotNeeded, waiting.Code, "already_at_wait_point");
                }

                target = await ChooseFreeEndpointAsync(robot, IsRecoveryPoint, cancellationToken);
            }
        }

        var pose = target is { } id ? await navigation.GetEndpointPoseAsync(id, cancellationToken) : null;
        if (pose is not { IsEnabled: true })
        {
            return new RobotDestinationResult(RobotDestinationResult.Retry, null, "no_free_parking");
        }

        try
        {
            await fleet.StartReturnToParkAsync(robotId, pose.Id, pose.X, pose.Y, pose.Yaw, cancellationToken);
        }
        catch (AppException refused)
        {
            return new RobotDestinationResult(RobotDestinationResult.Retry, pose.Code, refused.Code);
        }

        logger.LogInformation("Robot {RobotCode}: cancellation over, going to {Endpoint}", robot.Code, pose.Code);
        return new RobotDestinationResult(RobotDestinationResult.Sent, pose.Code, null);
    }

    /// <summary>Endpoints another robot stands on or is driving to (positioning, a recovery leg).</summary>
    /// <summary>
    /// Free floor close by for an idle robot in the way: none of the cells the waiting robot's whole planned path needs
    /// (nor its body), none another robot holds. Null without a semantic map bundle of the robot's map, or nothing free.
    /// </summary>
    /// <summary>The semantic traffic policy of this map (the Host's bundle), null when the bundle is another map's or missing.</summary>
    private WaroTrans.Fleet.Traffic.SemanticTrafficPolicy? PolicyFor(Guid mapVersionId)
    {
        var mapDir = trafficOptions?.Value.SemanticMapDirectory?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(mapDir) || !Directory.Exists(mapDir)
            || WaroTrans.Fleet.Traffic.SemanticReservation.TryReadManifestMapVersionId(mapDir) != mapVersionId
            || WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(mapDir, mapVersionId, "") is not { } loaded)
        {
            return null;
        }

        return trafficOptions!.Value.ApplySemanticOverrides(loaded);
    }

    private Task<(double X, double Y, double Yaw)?> YieldSpotAsync(
        RobotSnapshot blocker, Guid waiterId, WaroTrans.Fleet.Traffic.TrafficSnapshot snapshot, CancellationToken cancellationToken)
    {
        _ = cancellationToken;
        var mapDir = trafficOptions?.Value.SemanticMapDirectory?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(mapDir) || !Directory.Exists(mapDir)
            || WaroTrans.Fleet.Traffic.SemanticReservation.TryReadManifestMapVersionId(mapDir) != blocker.CurrentMapVersionId
            || WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(mapDir, blocker.CurrentMapVersionId, "") is not { } loaded
            || WaroTrans.Fleet.Traffic.FreeFloorGrid.TryLoad(mapDir) is not { } grid)
        {
            return Task.FromResult<(double, double, double)?>(null);
        }

        var policy = trafficOptions!.Value.ApplySemanticOverrides(loaded);
        var margin = trafficOptions.Value.EffectiveStandingMargin;
        var avoid = new HashSet<string>(StringComparer.Ordinal);
        var positions = new List<(double X, double Y)>();
        foreach (var r in snapshot.Robots.Where(r => r.RobotId != blocker.Id))
        {
            avoid.UnionWith(r.OccupiedResourceIds);
            if (r.X is double x && r.Y is double y)
            {
                positions.Add((x, y));
            }

            if (r.RobotId == waiterId && !r.ProposedPath.IsDefaultOrEmpty)
            {
                avoid.UnionWith(WaroTrans.Fleet.Traffic.SemanticReservation.WholePathResources(policy, r.ProposedPath));
            }
        }

        // "Zones" model: the waiting robot waits for a whole zone (a bay). A spot still inside it frees nothing (lab
        // 2026-12-01 H2: idle RBT-002 "made way" to free floor 0.3 m away inside ROOM-B, three times, while RBT-001 waited
        // for ROOM-B at QUEUE-A). The cells of every zone the waiter is queued on are avoided too.
        var waitedZones = snapshot.Waits
            .Where(w => w.RobotId == waiterId && w.ResourceId.StartsWith("zone:", StringComparison.Ordinal))
            .Select(w => w.ResourceId["zone:".Length..])
            .ToHashSet(StringComparer.Ordinal);
        if (waitedZones.Count > 0 && !policy.TrafficZones.IsDefaultOrEmpty)
        {
            var cell = policy.EffectiveCellSize;
            foreach (var zone in policy.TrafficZones.Where(z => waitedZones.Contains(z.Code)))
            {
                var (x0, x1) = (zone.Ring.Min(p => p.X), zone.Ring.Max(p => p.X));
                var (y0, y1) = (zone.Ring.Min(p => p.Y), zone.Ring.Max(p => p.Y));
                for (var ix = (int)Math.Floor(x0 / cell); ix <= (int)Math.Ceiling(x1 / cell); ix++)
                {
                    for (var iy = (int)Math.Floor(y0 / cell); iy <= (int)Math.Ceiling(y1 / cell); iy++)
                    {
                        if (WaroTrans.Fleet.Traffic.TrafficZones.ZoneAt(policy.TrafficZones, (ix + 0.5) * cell, (iy + 0.5) * cell)?.Code == zone.Code)
                        {
                            avoid.Add(WaroTrans.Fleet.Traffic.SemanticReservation.CellId(ix, iy));
                        }
                    }
                }
            }
        }

        return Task.FromResult(WaroTrans.Fleet.Traffic.YieldSpots.Find(
            policy, grid, blocker.PoseX, blocker.PoseY, avoid, positions, margin,
            maxRadius: Execution.JobExecutionEngine.GoalYieldSpotMaxMeters));
    }

    private async Task<HashSet<Guid>> TakenEndpointsAsync(RobotSnapshot robot, IReadOnlyList<EndpointPoseWithType> endpoints, CancellationToken cancellationToken)
    {
        // Every body on the map, a failed robot or one in maintenance too: it cannot make way (lab 2026-11-29).
        var others = (await fleet.GetDispatchCandidatesAsync(robot.CurrentMapVersionId, cancellationToken))
            .Concat((await fleet.GetIdleRobotsAsync(cancellationToken)).Select(i => i.Robot))
            .Concat(await fleet.GetRobotsOnMapAsync(robot.CurrentMapVersionId, cancellationToken))
            .Where(r => r.Id != robot.Id && r.CurrentMapVersionId == robot.CurrentMapVersionId)
            .GroupBy(r => r.Id)
            .Select(g => g.First())
            .ToList();
        var busyRobots = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.RobotId != robot.Id && a.EndedAt == null)
            .Select(a => a.RobotId)
            .Distinct()
            .ToListAsync(cancellationToken);
        foreach (var busyId in busyRobots.Where(id => others.All(o => o.Id != id)))
        {
            if (await fleet.GetRobotAsync(busyId, cancellationToken) is { } busy && busy.CurrentMapVersionId == robot.CurrentMapVersionId)
            {
                others.Add(busy);
            }
        }

        var taken = (await fleet.GetPositioningTargetsAsync(robot.CurrentMapVersionId, cancellationToken)).ToHashSet();
        var legs = await db.JobSteps.AsNoTracking()
            .Where(s => s.StepType == StepType.MOVE && s.Status != JobStepStatus.COMPLETED && s.JobTask.Job.Status == JobStatus.RUNNING)
            .Select(s => s.OutputValues)
            .ToListAsync(cancellationToken);
        foreach (var outputs in legs)
        {
            if (outputs.TryGetValue(JobExecutionEngine.CancelRecoveryToKey, out var leg) && leg.ValueKind == JsonValueKind.String)
            {
                taken.Add(leg.GetGuid());
            }
        }

        taken.UnionWith(await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.SourceEndpointId != null)
            .Select(c => c.SourceEndpointId!.Value)
            .ToListAsync(cancellationToken));

        foreach (var e in endpoints.Where(e => others.Any(r => Distance(r, e) <= OccupiedRadius(e))))
        {
            taken.Add(e.Id);
        }

        return taken;
    }

    private async Task<Job> RunAsync(RobotSnapshot robot, string workflowCode, string input, Guid endpointId, Guid? actor, CancellationToken cancellationToken)
    {
        var pose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken);
        if (pose is not { IsEnabled: true } || pose.MapVersionId != robot.CurrentMapVersionId)
        {
            throw new DomainValidationException("That endpoint is disabled or on another map.", "endpoint_invalid");
        }

        var workflow = await PublishedWorkflowAsync(workflowCode, cancellationToken);
        var jobId = await provisioner.ProvisionRobotJobAsync(
            new RobotJobRequest(
                robot.WarehouseId,
                robot.CurrentMapVersionId,
                workflow,
                $"robot-care:{workflowCode}:{robot.Id:N}:{Guid.NewGuid():N}",
                new Dictionary<string, JsonElement> { [input] = JsonSerializer.SerializeToElement(endpointId) }),
            cancellationToken);
        try
        {
            return await engine.StartAsync(jobId, robot.Id, cancellationToken, new JobExecutionEngine.DispatchOverride(actor, null, RobotCare: true));
        }
        catch (AppException)
        {
            // The robot could not take it: a Job nobody will start again must not stay behind.
            db.ChangeTracker.Clear();
            var job = await db.Jobs.FirstAsync(j => j.Id == jobId, cancellationToken);
            db.Jobs.Remove(job);
            await db.SaveChangesAsync(cancellationToken);
            throw;
        }
    }

    private async Task<RobotSnapshot> RobotAsync(Guid robotId, CancellationToken cancellationToken) =>
        await fleet.GetRobotAsync(robotId, cancellationToken)
        ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");

    private async Task<Guid> PublishedWorkflowAsync(string code, CancellationToken cancellationToken)
    {
        var id = await db.Workflows.AsNoTracking()
            .Where(w => w.Code == code && w.Status == WorkflowStatus.PUBLISHED)
            .OrderByDescending(w => w.VersionNo)
            .Select(w => (Guid?)w.Id)
            .FirstOrDefaultAsync(cancellationToken);
        return id ?? throw new ConflictException($"Publish the workflow {code} first (samples/workflows has one).", "workflow_not_published");
    }

    /// <summary>
    /// A free place for the robot. When <paramref name="workflowCode"/>'s published version names an EndpointGroup (an
    /// ADMIN_INPUT variable of format WAYPOINT_GROUP) on the robot's map, its members are the candidates and its selection
    /// policy decides; otherwise every enabled place matching <paramref name="kind"/>, nearest first.
    /// </summary>
    private async Task<Guid?> ChooseFreeEndpointAsync(
        RobotSnapshot robot,
        Func<EndpointPoseWithType, bool> kind,
        CancellationToken cancellationToken,
        string? workflowCode = null)
    {
        var group = workflowCode is null ? null : await ConfiguredGroupAsync(workflowCode, robot, cancellationToken);
        var candidates = group?.Members
            ?? (await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken)).Where(e => kind(e) && e.IsEnabled).ToList();
        // Never into the fence of a charger another robot takes (ChargerGuard).
        candidates = Services.ChargerGuard.Usable(
            candidates, await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, robot.CurrentMapVersionId, cancellationToken), robot.Id);
        var selector = freeEndpoints ?? new Services.FreeEndpointSelector(db, fleet, idle);
        return await selector.ChooseAsync(robot, candidates, group?.SelectionPolicy ?? EndpointSelectionPolicy.NEAREST, null, cancellationToken);
    }

    /// <summary>The EndpointGroup an administrator chose in the published workflow, when it is active and on the robot's map.</summary>
    private async Task<EndpointGroupSnapshot?> ConfiguredGroupAsync(string workflowCode, RobotSnapshot robot, CancellationToken cancellationToken)
    {
        var variables = await db.Workflows.AsNoTracking()
            .Where(w => w.Code == workflowCode && w.Status == WorkflowStatus.PUBLISHED)
            .OrderByDescending(w => w.VersionNo)
            .Select(w => w.VariablesSchema)
            .FirstOrDefaultAsync(cancellationToken);
        var configured = variables?
            .Where(v => v.Format == ValueObjects.WorkflowVariableDefinition.WaypointGroupFormat && v.ConfiguredValue is { ValueKind: JsonValueKind.String })
            .Select(v => v.ConfiguredValue!.Value.TryGetGuid(out var id) ? id : (Guid?)null)
            .FirstOrDefault(id => id is not null);
        if (configured is not { } groupId)
        {
            return null;
        }

        // Configured on the map published back then: the group with the same code on the robot's map.
        if (await navigation.ResolvePlaceOnMapAsync(groupId, robot.CurrentMapVersionId, cancellationToken) is { TargetId: { } onMap })
        {
            groupId = onMap;
        }

        var group = await navigation.GetEndpointGroupAsync(groupId, cancellationToken);
        if (group is not { IsActive: true } || group.MapVersionId != robot.CurrentMapVersionId)
        {
            logger.LogWarning(
                "{Workflow}: endpoint group {GroupId} is inactive or not on {Robot}'s map; choosing by endpoint type instead",
                workflowCode, groupId, robot.Code);
            return null;
        }

        return group;
    }

    /// <summary>
    /// "Zones" traffic: whether the robot can get to (x, y) without driving through a zone another robot holds (A* on
    /// the bundle's static costmap, with its body width). Other traffic models, or no bundle: always true. Sim V030
    /// 2026-11-29 (K6): a robot freed by a cancel was sent to the nearest wait point, whose way led through the zone the
    /// loaded robot held; the two then blocked each other.
    /// </summary>
    private async Task<Func<double, double, bool>> ClearOfOthersAsync(RobotSnapshot robot, CancellationToken cancellationToken)
    {
        var dir = trafficOptions?.Value.SemanticMapDirectory?.Trim();
        if (trafficOptions?.Value.ZonesOnlyRequested != true || traffic is null || string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
        {
            return (_, _) => true;
        }

        var grid = Services.RouteCostEvaluator.FromBundle(dir);
        var policy = WaroTrans.Fleet.Traffic.SemanticReservation.TryLoadFromDirectory(dir, robot.CurrentMapVersionId, "");
        if (grid is null || policy is null || policy.TrafficZones.IsDefaultOrEmpty)
        {
            return (_, _) => true;
        }

        var snapshot = await traffic.GetTrafficSnapshotAsync(cancellationToken);
        var theirs = snapshot.Resources
            .Where(r => r.ResourceId.StartsWith("zone:", StringComparison.Ordinal)
                        && r.Holders.Any(h => h != robot.Id) && !r.Holders.Contains(robot.Id))
            .Select(r => r.ResourceId["zone:".Length..])
            .ToHashSet(StringComparer.Ordinal);
        if (theirs.Count == 0)
        {
            return (_, _) => true;
        }

        var (_, halfWidth, _) = trafficOptions!.Value.FootprintOf(robot.Code);
        var reach = halfWidth + Math.Max(0, trafficOptions.Value.LocalizationMarginMeters);
        return (x, y) =>
        {
            var route = Services.RouteCostEvaluator.Plan(grid, robot.PoseX, robot.PoseY, x, y);
            if (!route.Found)
            {
                return false;
            }

            foreach (var (c, r) in route.Cells)
            {
                var (cx, cy) = grid.Center(c, r);
                if (WaroTrans.Fleet.Traffic.SemanticReservation.BodyZoneCodes(policy, cx, cy, reach).Overlaps(theirs))
                {
                    return false;
                }
            }

            return true;
        };
    }

    /// <summary>
    /// The free parking place an idle robot goes to: no robot on it or heading for it, a way clear of the zones other
    /// robots hold first, then the nearest. Null when every parking place is taken.
    /// </summary>
    private async Task<Guid?> FreeReachableParkAsync(
        RobotSnapshot robot, IReadOnlyList<EndpointPoseWithType> endpoints, CancellationToken cancellationToken)
    {
        var parks = endpoints.Where(e => e.IsEnabled && e.EndpointType == EndpointType.PARK).ToList();
        if (parks.Count == 0)
        {
            return null;
        }

        var taken = await TakenEndpointsAsync(robot, parks, cancellationToken);
        var clear = await ClearOfOthersAsync(robot, cancellationToken);
        return parks.Where(e => !taken.Contains(e.Id))
            .OrderByDescending(e => clear(e.X, e.Y))
            .ThenBy(e => Distance(robot, e))
            .Select(e => (Guid?)e.Id)
            .FirstOrDefault();
    }

    // ------------------------------------------------------------------ one robot at the charger (ChargerGuard)

    /// <summary>The robot that takes the charger has got there (not still on its way).</summary>
    private async Task<bool> StandsAtChargerAsync(Services.ChargerGuard.Occupied taken, CancellationToken cancellationToken) =>
        await fleet.GetRobotAsync(taken.RobotId, cancellationToken) is { } robot
        && Math.Sqrt(Math.Pow(robot.PoseX - taken.X, 2) + Math.Pow(robot.PoseY - taken.Y, 2)) <= Services.ChargerGuard.AtChargerMeters;

    /// <summary>The endpoints of the robot's map it may be sent to: none in the fence of a charger another robot takes.</summary>
    private async Task<IReadOnlyList<EndpointPoseWithType>> UsableEndpointsAsync(RobotSnapshot robot, CancellationToken cancellationToken) =>
        Services.ChargerGuard.Usable(
            await navigation.GetEndpointsOnMapAsync(robot.CurrentMapVersionId, cancellationToken),
            await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, robot.CurrentMapVersionId, cancellationToken),
            robot.Id);

    /// <summary>
    /// Before <paramref name="robot"/> goes to charge at <paramref name="chargerId"/>: every idle robot standing within
    /// <see cref="Services.ChargerGuard.NeighbourhoodMeters"/> of that charger is sent to a free place outside that fence (a
    /// queue point on MAP-ONE-V032, where both parking places lie next to the charger). Returns the codes of the robots still
    /// in the fence (just sent away, on their way, busy or held): the charge waits until there are none.
    /// </summary>
    private async Task<IReadOnlyList<string>> ClearChargerFenceAsync(RobotSnapshot robot, Guid chargerId, CancellationToken cancellationToken)
    {
        if (await navigation.GetEndpointPoseAsync(chargerId, cancellationToken) is not { } charger)
        {
            return [];
        }

        var inFence = (await fleet.GetRobotsOnMapAsync(robot.CurrentMapVersionId, cancellationToken))
            .Where(r => r.Id != robot.Id
                        && Math.Sqrt(Math.Pow(r.PoseX - charger.X, 2) + Math.Pow(r.PoseY - charger.Y, 2)) <= Services.ChargerGuard.NeighbourhoodMeters)
            .ToList();
        if (inFence.Count == 0)
        {
            return [];
        }

        var now = clock.GetUtcNow();
        var idleIds = (await fleet.GetIdleRobotsAsync(cancellationToken)).Select(i => i.Robot.Id).ToHashSet();
        var positioning = await fleet.GetPositioningRobotIdsAsync(cancellationToken);
        // The fence as it will be once this robot's charge starts.
        Services.ChargerGuard.Occupied[] fenceOf = [new(robot.Id, charger.Id, charger.Code, charger.X, charger.Y)];
        foreach (var other in inFence)
        {
            if (!idleIds.Contains(other.Id) || positioning.Contains(other.Id) || other.InManualMode || other.MotionHeld
                || Execution.JobExecutionEngine.InManualRescue(other.Id)
                || other.LocalizationStatus != LocalizationStatus.LOCALIZED
                || other.LastTelemetryAt is not { } seen || (now - seen).TotalSeconds > FreshPoseSeconds
                || await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == other.Id && a.EndedAt == null, cancellationToken))
            {
                continue; // busy, held or lost: waited for, it leaves by itself (or a person moves it)
            }

            var endpoints = Services.ChargerGuard.Usable(
                await navigation.GetEndpointsOnMapAsync(other.CurrentMapVersionId, cancellationToken), fenceOf, other.Id);
            var target = await FreeReachableParkAsync(other, endpoints, cancellationToken)
                         ?? await ChooseFreeEndpointAsync(other, e => IsRecoveryPoint(e) && !Services.ChargerGuard.Fenced(e, fenceOf, other.Id), cancellationToken);
            if (target is not { } placeId || await navigation.GetEndpointPoseAsync(placeId, cancellationToken) is not { IsEnabled: true } place)
            {
                logger.LogWarning("Robot {Other} stands next to {Charger} and has no free place away from it: {Robot} cannot go to charge yet",
                    other.Code, charger.Code, robot.Code);
                continue;
            }

            try
            {
                await fleet.StartReturnToParkAsync(other.Id, place.Id, place.X, place.Y, place.Yaw, cancellationToken);
                logger.LogWarning("Robot {Robot} goes to charge at {Charger}: robot {Other} leaves the charger's side for {Place} and waits there",
                    robot.Code, charger.Code, other.Code, place.Code);
            }
            catch (AppException refused)
            {
                logger.LogInformation("Robot {Other} could not leave the charger's side yet: {Code}", other.Code, refused.Code);
            }
        }

        return inFence.Select(r => r.Code).ToList();
    }

    // ------------------------------------------------------------------ parking swap (two idle robots)

    /// <summary>What to do when a parked idle robot stands in the way of an idle robot's trip (deadlock B6, lab 2026-12-15).</summary>
    public enum ParkedInTheWay
    {
        /// <summary>The waiter goes to another parking place: swap (the parked robot takes it, the waiter its place).</summary>
        Swap,
        /// <summary>The waiter goes to a wait point while a parking place is free again: it stops and parks there.</summary>
        StopAndRepark,
        /// <summary>Stopped a moment ago: the idle return is sending it to the free place.</summary>
        Wait,
        /// <summary>Not a trip home (or nothing better): left to traffic and the other breakers.</summary>
        None
    }

    /// <summary>The B6 decision, kept free of I/O so the deadlock suite can test it.</summary>
    public static ParkedInTheWay DecideParkedInTheWay(bool waiterGoesToPark, bool waiterGoesToWaitPoint, bool otherParkFree, bool waiterStoppedRecently) =>
        waiterGoesToPark ? ParkedInTheWay.Swap
        : !waiterGoesToWaitPoint ? ParkedInTheWay.None
        : !otherParkFree ? ParkedInTheWay.Swap
        : waiterStoppedRecently ? ParkedInTheWay.Wait
        : ParkedInTheWay.StopAndRepark;

    /// <summary>
    /// "Don't rush" (lab 2026-12-15): a robot already parked leaves the fence of a charger only once the charger has been taken
    /// this long without a break; a robot that only passes by or stops there a moment never moves it.
    /// </summary>
    public const double FenceSettleSeconds = 10;

    private static readonly Dictionary<Guid, DateTimeOffset> FencedSince = [];

    /// <summary>True once the robot has stood in a taken charger's fence for <see cref="FenceSettleSeconds"/>; false clears it.</summary>
    public static bool FenceSettled(Guid robotId, bool fenced, DateTimeOffset now)
    {
        lock (YieldLock)
        {
            if (!fenced)
            {
                FencedSince.Remove(robotId);
                return false;
            }

            if (!FencedSince.TryGetValue(robotId, out var since))
            {
                FencedSince[robotId] = since = now;
            }

            return (now - since).TotalSeconds >= FenceSettleSeconds;
        }
    }

    /// <summary>A parking swap in progress: the parked robot drives on to <see cref="To"/>, the waiter takes <see cref="Leaves"/>.</summary>
    private sealed class ParkingSwap
    {
        public required Guid To { get; init; }
        public required Guid Waiter { get; init; }
        public required Guid Leaves { get; init; }
        public required DateTimeOffset Since { get; init; }
        public bool ParkedRobotSent { get; set; }
    }

    /// <summary>Parked robot → its swap. A swap not done in <see cref="ParkingSwapSeconds"/> is given up.</summary>
    private static readonly Dictionary<Guid, ParkingSwap> ParkingSwaps = [];

    private const double ParkingSwapSeconds = 90;

    /// <summary>The parked robot counts as gone from its place this far from it (its body clear of the waiter's way in).</summary>
    private const double ParkingSwapLeftMeters = 0.7;

    /// <summary>The robot takes part in a parking swap now: the idle return leaves it alone.</summary>
    private static bool InParkingSwap(Guid robotId)
    {
        lock (YieldLock)
        {
            return ParkingSwaps.ContainsKey(robotId) || ParkingSwaps.Values.Any(s => s.Waiter == robotId);
        }
    }

    /// <summary>
    /// Two idle robots, one parked in the way of the other going to park: no robot owns a parking place, so the parked one
    /// drives on to the place the other was heading for (when its way there is clear of the zones others hold) and the
    /// other takes the place it leaves. The waiter's trip is stopped first; <see cref="AdvanceParkingSwapsAsync"/> does
    /// the rest. False when no swap fits (the waiter is not heading for another parking place, or the way is not clear).
    /// </summary>
    private async Task<bool> StartParkingSwapAsync(
        RobotSnapshot parked, EndpointPoseWithType parkedOn, RobotSnapshot waiter, DateTimeOffset now, CancellationToken cancellationToken)
    {
        if (InParkingSwap(parked.Id) || InParkingSwap(waiter.Id))
        {
            return false;
        }

        var wanted = await fleet.GetRecentPositioningTargetAsync(waiter.Id, TimeSpan.FromMinutes(2), cancellationToken);
        var wantedPlace = wanted is { } wantedId
            ? (await navigation.GetEndpointsOnMapAsync(parked.CurrentMapVersionId, cancellationToken))
                .FirstOrDefault(e => e.Id == wantedId && e.IsEnabled && e.Id != parkedOn.Id)
            : null;
        // Deadlock B6 (lab 2026-12-15): the waiter may go to a wait point because every parking place was taken when it
        // was sent, and the parked robot stands in its way there (RBT-002 to EP-QUEUE-A through ZONE-PARKING-A, RBT-001
        // parked on EP-PARKING-A; traffic and the stall check both took it for a normal wait and neither moved).
        var toWaitPoint = wantedPlace is not null && wantedPlace.EndpointType != EndpointType.PARK && IsRecoveryPoint(wantedPlace);
        var freePark = toWaitPoint
            ? await FreeReachableParkAsync(waiter, await UsableEndpointsAsync(waiter, cancellationToken), cancellationToken)
            : null;
        bool stoppedRecently;
        lock (YieldLock)
        {
            stoppedRecently = LastYield.TryGetValue(waiter.Id, out var stopped) && (now - stopped).TotalSeconds < YieldCooldownSeconds;
        }

        var decision = DecideParkedInTheWay(
            wantedPlace is { EndpointType: EndpointType.PARK }, toWaitPoint, freePark is { } f && f != parkedOn.Id, stoppedRecently);
        if (decision == ParkedInTheWay.Wait)
        {
            return false; // stopped a moment ago: the idle return sends it to the free place
        }

        if (decision == ParkedInTheWay.StopAndRepark)
        {
            await fleet.YieldPositioningAsync(waiter.Id, Guid.Empty, cancellationToken);
            lock (YieldLock)
            {
                LastYield[waiter.Id] = now;
            }

            logger.LogInformation("Deadlock B6: robot {Parked} parked at {Park} is in the way of {Waiter} going to the wait point {Wanted}; a parking place is free again: {Waiter} stops and parks there instead",
                parked.Code, parkedOn.Code, waiter.Code, wantedPlace!.Code, waiter.Code);
            return true;
        }

        // Swap: to the parking place it wanted, or (none free) to the wait point while the waiter takes the parked one.
        var target = decision == ParkedInTheWay.Swap ? wantedPlace : null;

        var chargers = await Services.ChargerGuard.OccupiedAsync(db, fleet, navigation, parked.CurrentMapVersionId, cancellationToken);
        if (target is not null
            && (Services.ChargerGuard.Fenced(target, chargers, parked.Id) || Services.ChargerGuard.Fenced(parkedOn, chargers, waiter.Id)))
        {
            logger.LogInformation("Robot {Parked} and {Waiter}: no parking swap next to a charger another robot takes", parked.Code, waiter.Code);
            return false;
        }

        if (target is null)
        {
            logger.LogInformation("Robot {Parked} parked at {Park} is in the way of {Waiter}, which is not going to another parking place: no swap",
                parked.Code, parkedOn.Code, waiter.Code);
            return false;
        }

        var clear = await ClearOfOthersAsync(parked, cancellationToken);
        if (!clear(target.X, target.Y))
        {
            logger.LogInformation("Robot {Parked} cannot take {Target} from {Waiter}: its way there runs through a zone another robot holds",
                parked.Code, target.Code, waiter.Code);
            return false;
        }

        await fleet.YieldPositioningAsync(waiter.Id, Guid.Empty, cancellationToken);
        lock (YieldLock)
        {
            ParkingSwaps[parked.Id] = new ParkingSwap { To = target.Id, Waiter = waiter.Id, Leaves = parkedOn.Id, Since = now };
            LastYield[parked.Id] = now;
            LastYield[waiter.Id] = now;
        }

        logger.LogInformation("Parking swap: {Parked} parked at {Park} is in the way of {Waiter} going to {Target}; {Parked} drives on to {Target}, {Waiter} takes {Park}",
            parked.Code, parkedOn.Code, waiter.Code, target.Code, parked.Code, target.Code, waiter.Code, parkedOn.Code);
        return true;
    }

    /// <summary>
    /// Drives the parking swaps on, one call per RobotCare pass: once the waiter's trip has ended the parked robot goes to
    /// the place the waiter wanted; once it is on its way the waiter goes to the place it leaves (traffic holds the waiter
    /// back until the parked robot has left the zone). Each trip home is a positioning intent, one per robot and place.
    /// </summary>
    private async Task<int> AdvanceParkingSwapsAsync(DateTimeOffset now, CancellationToken cancellationToken)
    {
        List<(Guid Parked, ParkingSwap Swap)> swaps;
        lock (YieldLock)
        {
            swaps = ParkingSwaps.Select(s => (s.Key, s.Value)).ToList();
        }

        var started = 0;
        foreach (var (parkedId, swap) in swaps)
        {
            void Done()
            {
                lock (YieldLock)
                {
                    ParkingSwaps.Remove(parkedId);
                }
            }

            if ((now - swap.Since).TotalSeconds > ParkingSwapSeconds)
            {
                logger.LogWarning("Parking swap of robot {Parked} given up after {Seconds} s", parkedId, ParkingSwapSeconds);
                Done();
                continue;
            }

            var positioning = await fleet.GetPositioningRobotIdsAsync(cancellationToken);
            var parked = await fleet.GetRobotAsync(parkedId, cancellationToken);
            var waiter = await fleet.GetRobotAsync(swap.Waiter, cancellationToken);
            if (parked is null || waiter is null)
            {
                Done();
                continue;
            }

            if (!swap.ParkedRobotSent)
            {
                // Both trips that are still out end first (the waiter's to the place wanted, the parked robot's re-park).
                var waiterOut = positioning.Contains(waiter.Id);
                var parkedOut = positioning.Contains(parked.Id);
                if (waiterOut)
                {
                    await fleet.YieldPositioningAsync(waiter.Id, Guid.Empty, cancellationToken);
                }

                if (parkedOut)
                {
                    await fleet.YieldPositioningAsync(parked.Id, Guid.Empty, cancellationToken);
                }

                if (waiterOut || parkedOut)
                {
                    continue;
                }

                if (await navigation.GetEndpointPoseAsync(swap.To, cancellationToken) is not { IsEnabled: true } to)
                {
                    Done();
                    continue;
                }

                try
                {
                    await fleet.StartReturnToParkAsync(parked.Id, to.Id, to.X, to.Y, to.Yaw, cancellationToken);
                    swap.ParkedRobotSent = true;
                    started++;
                }
                catch (AppException refused)
                {
                    logger.LogInformation("Parking swap: robot {Parked} cannot drive on to {Target}: {Code}", parked.Code, to.Code, refused.Code);
                }

                continue;
            }

            if (positioning.Contains(waiter.Id))
            {
                Done();
                continue;
            }

            if (await navigation.GetEndpointPoseAsync(swap.Leaves, cancellationToken) is not { IsEnabled: true } leaves)
            {
                Done();
                continue;
            }

            // Only once the parked robot is really off that place: sent at once, the waiter drove at the robot still
            // standing there and the two held each other's way (lab V032 2026-12-07 CA8: 6 min, both NAVIGATEs RUNNING).
            if (Math.Sqrt(Math.Pow(parked.PoseX - leaves.X, 2) + Math.Pow(parked.PoseY - leaves.Y, 2)) < ParkingSwapLeftMeters)
            {
                if (!positioning.Contains(parked.Id))
                {
                    logger.LogInformation("Parking swap: robot {Parked} did not leave {Park}; swap given up", parked.Code, leaves.Code);
                    Done();
                }

                continue;
            }

            try
            {
                await fleet.StartReturnToParkAsync(waiter.Id, leaves.Id, leaves.X, leaves.Y, leaves.Yaw, cancellationToken);
                logger.LogInformation("Parking swap: robot {Waiter} takes {Park}, which robot {Parked} left", waiter.Code, leaves.Code, parked.Code);
                started++;
                Done();
            }
            catch (AppException refused)
            {
                logger.LogInformation("Parking swap: robot {Waiter} cannot take {Park} yet: {Code}", waiter.Code, leaves.Code, refused.Code);
            }
        }

        return started;
    }

    private double OccupiedRadius(EndpointPoseWithType endpoint) => Math.Max(endpoint.PositionTolerance, idle.Value.OccupiedRadiusMeters);

    private double ParkedRadius(EndpointPoseWithType endpoint) => Math.Max(endpoint.PositionTolerance, idle.Value.ParkedRadiusMeters);

    private static double Distance(RobotSnapshot robot, EndpointPoseWithType endpoint) =>
        Math.Sqrt(Math.Pow(robot.PoseX - endpoint.X, 2) + Math.Pow(robot.PoseY - endpoint.Y, 2));
}

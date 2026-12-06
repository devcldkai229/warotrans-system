using Microsoft.Extensions.Options;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.Dispatch;
using WaroTrans.Fleet.Traffic;
using WaroTrans.UnitTests.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet.Features.Dispatch;

/// <summary>
/// The one dispatch score: the way on the map (or the straight line times a detour factor), the missing battery and the
/// idle bonus counted from the end of the last Job; and the reasons a robot is held back (no way, pose not confirmed,
/// named for other work).
/// </summary>
public sealed class DispatchScoreTests
{
    private static readonly DateTimeOffset Now = new(2026, 11, 30, 10, 0, 0, TimeSpan.Zero);
    private static readonly Guid Map = Guid.NewGuid();
    private static readonly BatteryOptions Battery = new();
    private static readonly DispatchOptions Weights = new();

    private static Robot Ready(string code = "RBT-1", decimal battery = 80m, double x = 0, double y = 0)
    {
        var robot = Robot.Register(Guid.NewGuid(), Map, code, code, Now.AddDays(-1));
        robot.IsOnline = true;
        robot.Status = RobotStatus.AVAILABLE;
        robot.LocalizationStatus = LocalizationStatus.LOCALIZED;
        robot.BatteryPercent = battery;
        robot.BatteryMeasuredAt = Now.AddSeconds(-2);
        robot.PoseX = x;
        robot.PoseY = y;
        return robot;
    }

    private static DispatchCandidate Evaluate(Robot robot, DispatchQuery query, string check = LocalizationChecks.NotRequired,
        DateTimeOffset? lastCommand = null) =>
        DispatchEligibility.Evaluate(robot, query, Now, lastCommand, Battery, Weights, localizationCheck: check);

    [Fact]
    public void The_way_on_the_map_is_the_distance_when_it_was_planned()
    {
        var robot = Ready(battery: 80m, x: 0, y: 0);
        var query = new DispatchQuery(Map, 3, 0, new HashSet<Guid>()) { PathMeters = new Dictionary<Guid, double?> { [robot.Id] = 7.5 } };

        var candidate = Evaluate(robot, query);

        Assert.True(candidate.Eligible);
        Assert.Equal(7.5, candidate.DistanceMeters);
        Assert.Equal(DistanceKinds.Path, candidate.DistanceKind);
        Assert.DoesNotContain(DispatchReasons.DistanceStraightLine, candidate.Notes);
        // 7.5 m + 20 % missing × 0.05 − full idle bonus (never commanded: idle counts as the cap).
        Assert.Equal(7.5, candidate.DistanceTerm);
        Assert.Equal(1.0, candidate.BatteryTerm);
        Assert.Equal(-0.5, candidate.IdleTerm);
        Assert.Equal(8.0, candidate.Score);
    }

    [Fact]
    public void A_robot_with_no_way_to_the_pickup_is_not_eligible()
    {
        var robot = Ready();
        var query = new DispatchQuery(Map, 3, 0, new HashSet<Guid>()) { PathMeters = new Dictionary<Guid, double?> { [robot.Id] = null } };

        var candidate = Evaluate(robot, query);

        Assert.False(candidate.Eligible);
        Assert.Contains(DispatchReasons.NoPathToPickup, candidate.Reasons);
        Assert.Null(candidate.DistanceMeters);
    }

    [Fact]
    public void Without_a_bundle_the_straight_line_is_stretched_by_the_detour_factor()
    {
        var robot = Ready(x: 0, y: 0);
        var candidate = Evaluate(robot, new DispatchQuery(Map, 3, 4, new HashSet<Guid>()));

        Assert.Equal(7.0, candidate.DistanceMeters); // 5 m × 1.4
        Assert.Equal(DistanceKinds.Straight, candidate.DistanceKind);
        Assert.Contains(DispatchReasons.DistanceStraightLine, candidate.Notes);
    }

    [Theory]
    [InlineData(LocalizationChecks.Verifying, DispatchReasons.LocalizationVerifying)]
    [InlineData(LocalizationChecks.Unverified, DispatchReasons.LocalizationUnverified)]
    public void A_robot_whose_pose_is_not_confirmed_takes_no_new_work(string check, string reason)
    {
        var candidate = Evaluate(Ready(), new DispatchQuery(Map, null, null, new HashSet<Guid>()), check);

        Assert.False(candidate.Eligible);
        Assert.Contains(reason, candidate.Reasons);
        Assert.Equal(check, candidate.LocalizationCheck);
        // Verifying is only "busy for now" (a person who names it is waited for); unverified needs a person.
        Assert.Equal(check == LocalizationChecks.Verifying, candidate.Reasons.All(DispatchReasons.IsWaitable));
    }

    [Fact]
    public void A_robot_named_for_other_work_is_held_for_it()
    {
        var robot = Ready();
        var query = new DispatchQuery(Map, null, null, new HashSet<Guid>()) { HeldFor = new Dictionary<Guid, string> { [robot.Id] = "J-1" } };

        var candidate = Evaluate(robot, query);

        Assert.False(candidate.Eligible);
        Assert.Equal([DispatchReasons.ReservedForOther], candidate.Reasons);
        Assert.True(candidate.Reasons.All(DispatchReasons.IsWaitable));
    }

    [Fact]
    public void Idle_counts_from_the_end_of_the_last_job_not_from_the_last_command()
    {
        var robot = Ready();
        var query = new DispatchQuery(Map, null, null, new HashSet<Guid>())
        {
            LastJobEndedAt = new Dictionary<Guid, DateTimeOffset> { [robot.Id] = Now.AddSeconds(-300) }
        };

        // A traffic command a second ago does not make it "just busy".
        var candidate = Evaluate(robot, query, lastCommand: Now.AddSeconds(-1));

        Assert.Equal(300, candidate.IdleSeconds);
        Assert.Equal(-0.25, candidate.IdleTerm);
    }

    [Fact]
    public void Equal_scores_go_to_the_robot_idle_longer_not_to_the_first_code()
    {
        var a = Ready("RBT-001", 80m);
        var b = Ready("RBT-002", 80m);
        var query = new DispatchQuery(Map, null, null, new HashSet<Guid>())
        {
            LastJobEndedAt = new Dictionary<Guid, DateTimeOffset> { [a.Id] = Now.AddSeconds(-700), [b.Id] = Now.AddSeconds(-900) }
        };

        var ranked = DispatchEligibility.Rank([Evaluate(a, query), Evaluate(b, query)]);

        Assert.Equal(ranked[0].Score, ranked[1].Score); // both past the idle cap
        Assert.Equal("RBT-002", ranked[0].RobotCode);
    }

    // ------------------------------------------------------------------ the pose check after a restart

    private static LocalizationVerificationStore Store(TimeProvider clock, TrafficCoordinatorMode mode = TrafficCoordinatorMode.Semantic) =>
        new(clock, Options.Create(new TrafficOptions { Mode = mode }));

    [Fact]
    public void Only_semantic_traffic_asks_for_a_confirmed_pose()
    {
        var store = Store(new FakeTimeProvider(), TrafficCoordinatorMode.Active);
        Assert.Equal(LocalizationChecks.NotRequired, store.CheckOf(Ready(), checking: false));
        Assert.True(store.IsVerified(Ready()));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public void The_pose_check_runs_only_when_turned_on(bool enabled, bool required)
    {
        var store = new LocalizationVerificationStore(new FakeTimeProvider(),
            Options.Create(new TrafficOptions { Mode = TrafficCoordinatorMode.Semantic }),
            Options.Create(new LocalizationCheckOptions { Enabled = enabled }));
        Assert.Equal(required, store.Required);
        Assert.Equal(!required, store.IsVerified(Ready()));
        Assert.Equal(required ? LocalizationChecks.Verifying : LocalizationChecks.NotRequired, store.CheckOf(Ready(), checking: false));
    }

    [Fact]
    public void The_pose_check_is_off_unless_configured()
    {
        Assert.False(new LocalizationCheckOptions().Enabled);
    }

    [Fact]
    public void A_pose_is_checked_once_per_boot_and_again_after_the_robot_restarts()
    {
        var clock = new FakeTimeProvider();
        var started = clock.GetUtcNow();
        var store = Store(clock);
        var robot = Ready();
        robot.LastHeartbeatBootId = Guid.NewGuid();

        Assert.Equal(LocalizationChecks.Verifying, store.CheckOf(robot, checking: false)); // not tried yet: it will be
        Assert.True(store.MarkFailure(robot, "AMBIGUOUS"));
        Assert.False(store.MarkFailure(robot, "AMBIGUOUS")); // told once
        Assert.Equal(LocalizationChecks.Unverified, store.CheckOf(robot, checking: false));
        Assert.Equal(LocalizationChecks.Verifying, store.CheckOf(robot, checking: true));

        Assert.True(store.MarkVerified(robot, "LOCALIZE"));
        Assert.Equal(LocalizationChecks.Verified, store.CheckOf(robot, checking: false));
        Assert.Equal("LOCALIZE", store.View(robot, false).Method);

        // The robot restarted (a new boot id): its pose is asked for again, counted from now.
        clock.Advance(TimeSpan.FromMinutes(5));
        robot.LastHeartbeatBootId = Guid.NewGuid();
        Assert.Equal(LocalizationChecks.Verifying, store.CheckOf(robot, checking: false));
        Assert.Equal(started.AddMinutes(5), store.CountsSince(robot));
    }
}

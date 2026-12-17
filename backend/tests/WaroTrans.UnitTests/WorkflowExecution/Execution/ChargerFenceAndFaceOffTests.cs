using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Enums;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>
/// Lab 2026-12-14: one robot at the charger, the other waits outside the charger column (V032 poses). And the predictive
/// face-off: two robots driving at each other are parted before they stand nose to nose.
/// </summary>
public class ChargerFenceAndFaceOffTests
{
    private static readonly Guid Rbt1 = Guid.NewGuid();
    private static readonly Guid Rbt2 = Guid.NewGuid();
    private static readonly Guid ChargerId = Guid.NewGuid();

    private static EndpointPoseWithType Ep(string code, EndpointType type, double x, double y) =>
        new(Guid.NewGuid(), code, code, type, true, x, y, 0.12);

    private static readonly IReadOnlyList<EndpointPoseWithType> V032 =
    [
        Ep("EP-PARKING-A", EndpointType.PARK, 4.11, 0.29),
        Ep("EP-CHARGE", EndpointType.CHARGER, 4.18, -0.27),
        Ep("EP-PARKING-B", EndpointType.PARK, 4.07, -0.82),
        Ep("EP-QUEUE-B", EndpointType.QUEUE, 3.51, -0.32),
        Ep("EP-QUEUE-A", EndpointType.QUEUE, 2.11, 1.79),
        Ep("EP-INBOUND", EndpointType.WAYPOINT, 2.60, 2.30)
    ];

    private static readonly IReadOnlyList<ChargerGuard.Occupied> Rbt2Charging =
        [new ChargerGuard.Occupied(Rbt2, ChargerId, "EP-CHARGE", 4.18, -0.27)];

    [Fact]
    public void The_charger_column_and_its_queue_point_are_fenced_for_the_other_robot()
    {
        var usable = ChargerGuard.Usable(V032, Rbt2Charging, Rbt1).Select(e => e.Code).ToList();

        Assert.DoesNotContain("EP-PARKING-A", usable);
        Assert.DoesNotContain("EP-PARKING-B", usable);
        Assert.DoesNotContain("EP-QUEUE-B", usable);
        Assert.Contains("EP-QUEUE-A", usable);
        Assert.Contains("EP-INBOUND", usable);
        Assert.Contains("EP-CHARGE", usable); // a charger itself: free or taken is decided by who stands on it
    }

    [Fact]
    public void The_charging_robot_itself_is_not_fenced_and_nothing_is_fenced_without_a_charging_robot()
    {
        Assert.Equal(V032.Count, ChargerGuard.Usable(V032, Rbt2Charging, Rbt2).Count);
        Assert.Same(V032, ChargerGuard.Usable(V032, [], Rbt1));
    }

    [Fact]
    public void A_robot_standing_at_parking_b_stands_in_the_fence_one_at_queue_a_does_not()
    {
        Assert.NotNull(ChargerGuard.FenceAt(4.07, -0.82, Rbt2Charging, Rbt1));
        Assert.Null(ChargerGuard.FenceAt(2.11, 1.79, Rbt2Charging, Rbt1));
        Assert.Null(ChargerGuard.FenceAt(4.07, -0.82, Rbt2Charging, Rbt2));
    }

    private static RobotSnapshot Robot(RobotStatus status, double x, double y) =>
        new(Rbt1, "RBT-001", Guid.NewGuid(), Guid.NewGuid(), status, true, true, null, null, 80m, DateTimeOffset.UtcNow, x, y, 1.57);

    [Fact]
    public void A_robot_driving_past_the_charger_does_not_take_it()
    {
        // Lab 2026-12-15: RBT-001 going home to PARKING-A passed 0.3 m from EP-CHARGE; RBT-002 parked at PARKING-B was
        // sent away to EP-QUEUE-A and the two stood for good.
        Assert.Null(ChargerGuard.StandingAt(Robot(RobotStatus.EXECUTING, 4.05, -0.10), V032));
    }

    [Fact]
    public void A_robot_standing_at_the_charger_takes_it_and_one_at_parking_a_does_not()
    {
        Assert.Equal("EP-CHARGE", ChargerGuard.StandingAt(Robot(RobotStatus.AVAILABLE, 4.18, -0.25), V032)?.Code);
        Assert.Equal("EP-CHARGE", ChargerGuard.StandingAt(Robot(RobotStatus.CHARGING, 4.20, -0.30), V032)?.Code);
        Assert.Null(ChargerGuard.StandingAt(Robot(RobotStatus.AVAILABLE, 4.11, 0.29), V032));
    }

    // Two robots in one corridor, driving at each other along y = 1.0.
    private static readonly IReadOnlyList<(double X, double Y)> East = [(0.0, 1.0), (3.0, 1.0)];
    private static readonly IReadOnlyList<(double X, double Y)> West = [(3.0, 1.0), (0.0, 1.0)];

    [Fact]
    public void Head_on_in_a_corridor_is_seen_before_they_meet()
    {
        Assert.True(JobExecutionEngine.HeadOnAhead((1.0, 1.0), East, (2.2, 1.0), West, 1.6, previousGap: 1.3));
    }

    [Fact]
    public void Not_closing_in_or_already_close_or_too_far_is_not_a_face_off()
    {
        Assert.False(JobExecutionEngine.HeadOnAhead((1.0, 1.0), East, (2.2, 1.0), West, 1.6, previousGap: 1.2));
        Assert.False(JobExecutionEngine.HeadOnAhead((1.0, 1.0), East, (1.5, 1.0), West, 1.6, previousGap: 0.6));
        Assert.False(JobExecutionEngine.HeadOnAhead((0.2, 1.0), East, (2.5, 1.0), West, 1.6, previousGap: 2.5));
    }

    [Fact]
    public void Following_the_same_way_or_crossing_aside_is_not_a_face_off()
    {
        // Both drive east, one behind the other: the front one's path does not come back at the rear one.
        Assert.False(JobExecutionEngine.HeadOnAhead((1.0, 1.0), East, (2.2, 1.0), [(2.2, 1.0), (3.0, 1.0)], 1.6, previousGap: 1.3));
        // The other one turns off north 0.6 m before: its path never comes near the first robot.
        IReadOnlyList<(double X, double Y)> turnsOff = [(2.2, 1.0), (2.2, 3.0)];
        Assert.False(JobExecutionEngine.HeadOnAhead((1.0, 1.0), East, (2.2, 1.0), turnsOff, 1.6, previousGap: 1.3));
    }

    [Fact]
    public void Path_ahead_is_cut_at_the_look_ahead_length()
    {
        var ahead = JobExecutionEngine.PathAheadWithin(East, 0.5, 1.0, 1.0);
        Assert.Equal(0.5, ahead[0].X, 3);
        Assert.Equal(1.5, ahead[^1].X, 3);
        Assert.Equal(0.0, JobExecutionEngine.DistanceToPolyline(ahead, 1.2, 1.0), 3);
        Assert.Equal(0.5, JobExecutionEngine.DistanceToPolyline(ahead, 2.0, 1.0), 3);
    }
}

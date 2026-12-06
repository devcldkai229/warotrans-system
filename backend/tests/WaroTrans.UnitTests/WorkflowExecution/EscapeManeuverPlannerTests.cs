using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution;

/// <summary>
/// Two robots nose to nose (lab 2026-11-30): the way out is chosen on the map (walls, the other robot's body and its way
/// ahead), not "always back straight off and turn left".
/// </summary>
public class EscapeManeuverPlannerTests
{
    /// <summary>A 3 x 3 m open floor (origin -1.5, -1.5, 5 cm cells); <paramref name="wall"/> marks lethal cells.</summary>
    private static RouteCostEvaluator.CostGrid Floor(Func<double, double, bool>? wall = null)
    {
        const int n = 60;
        var cost = new byte[n * n];
        for (var r = 0; r < n; r++)
        {
            for (var c = 0; c < n; c++)
            {
                var (x, y) = (-1.5 + (c + 0.5) * 0.05, -1.5 + (r + 0.5) * 0.05);
                cost[r * n + c] = wall?.Invoke(x, y) == true ? (byte)100 : (byte)0;
            }
        }

        return new RouteCostEvaluator.CostGrid(n, n, 0.05, -1.5, -1.5, cost);
    }

    // R1 at the origin facing +x; R2 0.40 m ahead facing -x (bodies 0.08 m apart).
    private static readonly EscapeBody Me = new(0, 0, 0, 0.16, 0.13, 0.0);
    private static readonly EscapeBody Other = new(0.40, 0, Math.PI, 0.135, 0.12);

    /// <summary>R2 drives on straight through where R1 stands.</summary>
    private static readonly (double X, double Y)[] StraightOn = [(0.40, 0), (0.0, 0), (-0.5, 0), (-1.0, 0)];

    [Fact]
    public void Head_on_on_open_floor_it_moves_sideways_off_the_other_robots_way()
    {
        var best = EscapeManeuverPlanner.Best(Floor(), Me, Other, StraightOn);

        Assert.NotNull(best);
        Assert.NotEqual(0.0, best!.TurnRadians);
        Assert.True(best.ThenBackMeters > 0, best.Why);
        Assert.True(Math.Abs(best.FinalY) > 0.2, best.Why);
        Assert.True(best.PathClearanceMeters > 0.05, best.Why);
    }

    [Fact]
    public void A_wall_on_its_left_makes_it_go_right()
    {
        // Wall 0.25 m to the left of R1's centre line (y >= 0.25).
        var best = EscapeManeuverPlanner.Best(Floor((_, y) => y >= 0.25), Me, Other, StraightOn);

        Assert.NotNull(best);
        Assert.True(best!.FinalY < -0.2, best.Why);
    }

    [Fact]
    public void A_wall_on_its_right_makes_it_go_left()
    {
        var best = EscapeManeuverPlanner.Best(Floor((_, y) => y <= -0.25), Me, Other, StraightOn);

        Assert.NotNull(best);
        Assert.True(best!.FinalY > 0.2, best.Why);
    }

    [Fact]
    public void It_goes_to_the_side_the_other_robot_is_not_going_to()
    {
        // R2 is about to swing to R1's left side (+y), then on past R1.
        (double, double)[] swingsLeftOfMe = [(0.40, 0), (0.15, 0.30), (-0.3, 0.45), (-0.8, 0.45)];

        var best = EscapeManeuverPlanner.Best(Floor(), Me, Other, swingsLeftOfMe);

        Assert.NotNull(best);
        Assert.True(best!.FinalY < 0.05, best.Why);
    }

    [Fact]
    public void A_wall_right_behind_it_leaves_no_way_out()
    {
        // The wall 0.10 m behind R1's tail: it cannot back off at all.
        var best = EscapeManeuverPlanner.Best(Floor((x, _) => x <= -0.20), Me, Other, StraightOn);

        Assert.Null(best);
    }

    [Fact]
    public void A_pose_refused_by_traffic_is_never_chosen()
    {
        // Every pose with the centre above the centre line touches a zone the other robot holds.
        var best = EscapeManeuverPlanner.Best(Floor(), Me, Other, StraightOn, poseAllowed: (_, y, _) => y < 0.01);

        Assert.NotNull(best);
        Assert.True(best!.FinalY <= 0.01, best.Why);
    }

    [Fact]
    public void Body_gap_of_rectangles()
    {
        Assert.Equal(0.105, EscapeManeuverPlanner.BodyGap(Me, Other), 3);
        Assert.Equal(0.0, EscapeManeuverPlanner.BodyGap(Me, Other with { X = 0.2 }), 3);
    }
}

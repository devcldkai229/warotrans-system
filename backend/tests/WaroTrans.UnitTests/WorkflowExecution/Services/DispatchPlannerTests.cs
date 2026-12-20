using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Services;

/// <summary>Matching the waiting work with the free robots: the head is always served, then all of it drives the least.</summary>
public sealed class DispatchPlannerTests
{
    private static readonly Guid R1 = Guid.NewGuid();
    private static readonly Guid R2 = Guid.NewGuid();

    private static DispatchPlanner.WorkItem Item(string no) =>
        new(Guid.NewGuid(), no, false, null, null, null, 0, DateTimeOffset.UtcNow, no, new HashSet<Guid>(), null,
            [
                new DispatchCandidate(R1, "RBT-001", true, [], 80m, "OK", null, null, 0, "AVAILABLE", true),
                new DispatchCandidate(R2, "RBT-002", true, [], 80m, "OK", null, null, 0, "AVAILABLE", true)
            ],
            null);

    [Fact]
    public void All_the_work_drives_the_least_even_when_the_head_does_not_get_its_own_lowest_robot()
    {
        var head = Item("J-1");
        var next = Item("J-2");
        var costs = new Dictionary<(Guid, Guid), double>
        {
            [(head.JobId, R1)] = 3.0, [(head.JobId, R2)] = 3.1,
            [(next.JobId, R1)] = 1.0, [(next.JobId, R2)] = 5.0
        };

        var solution = DispatchPlanner.Solve([head, next], [R1, R2], (i, r) => costs[(i.JobId, r)]);

        Assert.Equal([R2, R1], solution.Best!.Robots);
        Assert.Equal(4.1, solution.Best.Total);
        // The pairing a Job-by-Job choice would have made is shown beside it, with its total.
        Assert.Contains(solution.Alternatives, a => !a.Chosen && Math.Abs(a.Total - 8.0) < 1e-9);
        Assert.Single(solution.Alternatives, a => a.Chosen);
    }

    [Fact]
    public void Two_trips_from_the_same_place_the_first_one_goes_to_the_robot_nearest_to_it()
    {
        // Prod 2026-12-20 16:39: both trips start at INBOUND, R2 stands in front of R1 on the only way there. Both pairings
        // cost the same; with R1 on the first trip it drove up to R2, which waited for its turn.
        var head = Item("J-9");
        var next = Item("J-10");

        var solution = DispatchPlanner.Solve([head, next], [R1, R2], (_, r) => r == R1 ? 4.2 : 3.1);

        Assert.Equal([R2, R1], solution.Best!.Robots);
        Assert.Equal(7.3, solution.Best.Total);
    }

    [Fact]
    public void With_one_robot_the_head_of_the_queue_gets_it_however_far_it_is()
    {
        var head = Item("J-1");
        var next = Item("J-2");

        var solution = DispatchPlanner.Solve([head, next], [R1], (i, _) => i == head ? 9.0 : 0.5);

        Assert.Equal([R1, null], solution.Best!.Robots);
    }

    [Fact]
    public void The_queue_decides_what_goes_and_the_matching_only_who_takes_it()
    {
        // Three trips, two robots: the third trip is the nearest for both, yet the first two go (queue order); they are
        // paired for the least total (lab 2026-11-30: a 1-container trip had jumped ahead of its 3-container trip).
        var first = Item("J-3");
        var second = Item("J-4");
        var third = Item("J-5");
        var costs = new Dictionary<(Guid, Guid), double>
        {
            [(first.JobId, R1)] = 6.4, [(first.JobId, R2)] = 4.1,
            [(second.JobId, R1)] = 6.0, [(second.JobId, R2)] = 5.0,
            [(third.JobId, R1)] = 3.0, [(third.JobId, R2)] = 3.8
        };

        var solution = DispatchPlanner.Solve([first, second, third], [R1, R2], (i, r) => costs[(i.JobId, r)]);

        Assert.Equal([R2, R1, null], solution.Best!.Robots); // 4.1 + 6.0 = 10.1 beats 6.4 + 5.0
        Assert.All(solution.Alternatives, a => Assert.DoesNotContain(a.Pairings, p => p.JobNo == "J-5"));
    }

    [Fact]
    public void A_robot_that_cannot_take_some_work_is_only_matched_with_the_rest()
    {
        var head = Item("J-1");
        var next = Item("J-2");

        // R1 cannot take the head (no way, too small …): R2 takes it, R1 the next one.
        var solution = DispatchPlanner.Solve([head, next], [R1, R2], (i, r) => i == head && r == R1 ? null : 1.0);

        Assert.Equal([R2, R1], solution.Best!.Robots);
    }

    [Fact]
    public void Nothing_to_match_gives_no_solution()
    {
        Assert.Null(DispatchPlanner.Solve([], [R1], (_, _) => 1).Best);
        Assert.Null(DispatchPlanner.Solve([Item("J-1")], [R1], (_, _) => null).Best);
    }
}

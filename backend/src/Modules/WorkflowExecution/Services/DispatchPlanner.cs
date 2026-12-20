using System.Globalization;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// The one way robots are given work (the queue runs it every few seconds). In order:
/// 1. robots are filtered (dispatch eligibility: online, available, pose confirmed, battery, load, a way to the pickup …);
/// 2. a robot that just finished a trip takes the next trip of the same request;
/// 3. work a person named a robot for runs on that robot only, once it is free;
/// 4. the rest — queued Jobs and recoveries left to the system — is matched with the free robots so that all of it
///    drives the least (score = the way on the map + missing battery − idle bonus), the head of the queue always served;
/// 5. a robot refused when the work starts is replaced by the next one.
/// Every start is stored as a decision: who chose (the system, or a person who named the robot), why, every candidate and
/// what became of it, and the pairings that were weighed.
/// </summary>
public sealed class DispatchPlanner(
    WorkflowExecutionDbContext db,
    JobExecutionEngine engine,
    IOptions<JobQueueOptions> options,
    ILogger<DispatchPlanner> logger,
    IOptions<RecoveryOptions>? recoveryOptions = null)
{
    /// <summary>How often the dispatcher plans again in one run after robots were refused at the start.</summary>
    public const int MaxRounds = 4;

    /// <summary>
    /// A robot refused for some work is not tried for it again for this long (the queue runs every 2 s; lab 2026-11-30:
    /// a refused rescue robot was tried, and logged, every 2 s). Other work may still take it at once.
    /// </summary>
    public static readonly TimeSpan RefusalBackoff = TimeSpan.FromSeconds(30);

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<(Guid JobId, Guid RobotId), (string Code, DateTimeOffset Until)>
        RecentRefusals = new();

    /// <summary>One piece of waiting work: a queued Job, or a recovery waiting for its second robot.</summary>
    public sealed record WorkItem(
        Guid JobId,
        string JobNo,
        bool Recovery,
        Guid? ReservedRobotId,
        Guid? ReservedBy,
        DateTimeOffset? ReservedAt,
        double QueueScore,
        DateTimeOffset Since,
        string ProvisioningKey,
        IReadOnlySet<Guid> RequestIds,
        Guid? EndpointId,
        IReadOnlyList<DispatchCandidate> Candidates,
        string? BlockingReason);

    /// <summary>What the dispatcher decided to start: this work on this robot, with the decision to store.</summary>
    public sealed record Pick(WorkItem Item, Guid RobotId, JobExecutionEngine.PlannedDispatch Plan);

    /// <summary>A plan: what to start now, and the work considered (for the notes on what waits).</summary>
    public sealed record DispatchPlan(IReadOnlyList<Pick> Picks, IReadOnlyList<WorkItem> Items);

    /// <returns>How many pieces of work were started.</returns>
    public async Task<int> RunAsync(CancellationToken cancellationToken = default)
    {
        var grace = TimeSpan.FromSeconds(Math.Max(1, recoveryOptions?.Value.OfflineGraceSeconds ?? 120));
        if (await engine.DropUnusableReservationsAsync(grace, cancellationToken) > 0)
        {
            db.ChangeTracker.Clear();
        }

        // Refusals of the last seconds still count (backoff), so a refused pairing is not retried every tick.
        var now = DateTimeOffset.UtcNow;
        var refused = new Dictionary<Guid, List<(Guid RobotId, string Code)>>();
        foreach (var (key, value) in RecentRefusals)
        {
            if (value.Until <= now)
            {
                RecentRefusals.TryRemove(key, out _);
                continue;
            }

            (refused.TryGetValue(key.JobId, out var recent) ? recent : refused[key.JobId] = []).Add((key.RobotId, value.Code));
        }

        var started = 0;
        DispatchPlan plan = new([], []);
        for (var round = 0; round < MaxRounds; round++)
        {
            plan = await PlanAsync(refused, cancellationToken);
            if (plan.Picks.Count == 0) break;

            var anyRefused = false;
            foreach (var pick in plan.Picks)
            {
                try
                {
                    if (pick.Item.Recovery)
                    {
                        await engine.AssignRecoveryRobotAsync(pick.Item.JobId, pick.RobotId, pick.Item.EndpointId, cancellationToken,
                            access: null, plan: pick.Plan);
                    }
                    else
                    {
                        var actor = pick.Plan.Source == DispatchSources.Operator ? pick.Item.ReservedBy : null;
                        await engine.StartAsync(pick.Item.JobId, pick.RobotId, cancellationToken,
                            new JobExecutionEngine.DispatchOverride(actor, null, Plan: pick.Plan));
                    }

                    started++;
                    logger.LogInformation("Dispatch: {JobNo}{Kind} → {Robot} ({Source} {Why})", pick.Item.JobNo,
                        pick.Item.Recovery ? " (recovery)" : "", RobotCode(pick), pick.Plan.Source, pick.Plan.Explanation.Code);
                }
                catch (AppException refusal)
                {
                    var code = refusal.Code ?? "refused";
                    (refused.TryGetValue(pick.Item.JobId, out var list) ? list : refused[pick.Item.JobId] = []).Add((pick.RobotId, code));
                    RecentRefusals[(pick.Item.JobId, pick.RobotId)] = (code, DateTimeOffset.UtcNow + RefusalBackoff);
                    anyRefused = true;
                    logger.LogInformation("Dispatch: {Robot} refused for {JobNo}: {Code} {Message}", RobotCode(pick), pick.Item.JobNo, code, refusal.Message);
                }
                finally
                {
                    db.ChangeTracker.Clear();
                }
            }

            if (!anyRefused) break;
        }

        await NoteWhatWaitsAsync(plan, refused, cancellationToken);
        return started;
    }

    private static string RobotCode(Pick pick) =>
        pick.Plan.Candidates.FirstOrDefault(c => c.RobotId == pick.RobotId)?.RobotCode ?? pick.RobotId.ToString();

    /// <summary>The whole decision for this moment, without starting anything (steps 1-4; refusals so far for step 5).</summary>
    public async Task<DispatchPlan> PlanAsync(
        IReadOnlyDictionary<Guid, List<(Guid RobotId, string Code)>>? refusedSoFar = null, CancellationToken cancellationToken = default)
    {
        var refused = refusedSoFar ?? new Dictionary<Guid, List<(Guid RobotId, string Code)>>();
        var items = await LoadWorkAsync(cancellationToken);
        if (items.Count == 0) return new DispatchPlan([], items);
        var context = await engine.DispatchContextAsync(null, cancellationToken);

        // Step 1: what each robot would score for each piece of work (eligible, and not refused for it this run).
        double? Cost(WorkItem item, Guid robot) =>
            item.Candidates.FirstOrDefault(c => c.RobotId == robot) is { Eligible: true } c
            && !(refused.TryGetValue(item.JobId, out var no) && no.Any(r => r.RobotId == robot))
                ? c.Score ?? 0
                : null;

        // A robot named for other waiting work still takes the next trip of its own request (step 2), and the work it
        // was named for (step 3): there being named is the only thing that holds it.
        double? CostOfNamed(WorkItem item, Guid robot) =>
            item.Candidates.FirstOrDefault(c => c.RobotId == robot) is { } c
            && (c.Eligible || c.Reasons.All(r => r == DispatchReasons.ReservedForOther))
            && !(refused.TryGetValue(item.JobId, out var no) && no.Any(r => r.RobotId == robot))
                ? c.Score ?? 0
                : null;

        var robots = items.SelectMany(i => i.Candidates)
            .Where(c => c.Eligible || c.Reasons.All(r => r == DispatchReasons.ReservedForOther))
            .Select(c => c.RobotId).Distinct().ToList();
        var assigned = new Dictionary<Guid, (WorkItem Item, string Why)>(); // robot → work
        var taken = new HashSet<Guid>(); // work already given a robot

        // Step 1b: payload recoveries before any other work, the one opened first first (no priority to set: cargo stuck on
        // a failed robot always goes first). A rescue robot an Administrator named waits for that robot; otherwise the
        // eligible free robot with the lowest score goes.
        foreach (var item in items.Where(i => i.Recovery))
        {
            Guid? pick = null;
            if (item.ReservedRobotId is { } named)
            {
                if (!assigned.ContainsKey(named) && CostOfNamed(item, named) is not null) pick = named;
            }
            else
            {
                pick = robots.Where(r => !assigned.ContainsKey(r))
                    .Select(r => (Robot: r, Cost: Cost(item, r)))
                    .Where(x => x.Cost is not null)
                    .OrderBy(x => x.Cost)
                    .Select(x => (Guid?)x.Robot)
                    .FirstOrDefault();
            }

            if (pick is not { } robot) continue;
            assigned[robot] = (item, item.ReservedRobotId is null ? DispatchExplanations.PayloadRecoveryFirst : DispatchExplanations.OperatorReserved);
            taken.Add(item.JobId);
        }

        // Step 2: a robot that just finished a trip takes the next trip of the same request.
        var lastRequests = await LastRequestsAsync(robots, cancellationToken);
        foreach (var robot in robots.OrderByDescending(r => lastRequests.TryGetValue(r, out var l) ? l.EndedAt : DateTimeOffset.MinValue))
        {
            if (assigned.ContainsKey(robot) || !lastRequests.TryGetValue(robot, out var last)) continue;
            var next = items
                .Where(i => !i.Recovery && !taken.Contains(i.JobId) && (i.ReservedRobotId is null || i.ReservedRobotId == robot)
                            && i.RequestIds.Overlaps(last.RequestIds) && CostOfNamed(i, robot) is not null)
                .OrderBy(i => i.ProvisioningKey, StringComparer.Ordinal)
                .FirstOrDefault();
            if (next is null) continue;
            assigned[robot] = (next, DispatchExplanations.SameRequest);
            taken.Add(next.JobId);
        }

        // Step 3: work a person named a robot for runs on that robot only, once it is free.
        foreach (var item in items.Where(i => i.ReservedRobotId is not null && !taken.Contains(i.JobId)))
        {
            var robot = item.ReservedRobotId!.Value;
            if (assigned.ContainsKey(robot) || CostOfNamed(item, robot) is null) continue;
            assigned[robot] = (item, DispatchExplanations.OperatorReserved);
            taken.Add(item.JobId);
        }

        // Step 4: the rest, matched together with the free robots for the least total score.
        var pool = items.Where(i => i.ReservedRobotId is null && !taken.Contains(i.JobId)).ToList();
        // Recoveries no robot could take yet stay at the head of the window; the Jobs are windowed by queue score.
        var headJob = pool.FirstOrDefault(i => !i.Recovery);
        var window = pool
            .Where(i => i.Recovery || headJob is null || i.QueueScore >= headJob.QueueScore - options.Value.SwapWindowMinutes)
            .Take(Math.Max(1, options.Value.BatchMaxJobs))
            .ToList();
        var free = robots.Where(r => !assigned.ContainsKey(r) && window.Any(i => Cost(i, r) is not null))
            .Take(Math.Max(1, options.Value.BatchMaxJobs))
            .ToList();
        var solution = Solve(window, free, Cost);
        if (solution.Best is { } best)
        {
            for (var i = 0; i < window.Count; i++)
            {
                if (best.Robots[i] is { } robot)
                {
                    assigned[robot] = (window[i], DispatchExplanations.LowestScore);
                    taken.Add(window[i].JobId);
                }
            }
        }

        // The decisions: why each robot, and what became of every candidate.
        var jobOf = assigned.ToDictionary(a => a.Key, a => a.Value.Item);
        var picks = new List<Pick>();
        foreach (var (robot, (item, step)) in assigned)
        {
            var chosen = item.Candidates.First(c => c.RobotId == robot);
            var (source, explanation) = step switch
            {
                DispatchExplanations.SameRequest => (DispatchSources.System, new DispatchExplanation(DispatchExplanations.SameRequest,
                    new Dictionary<string, string>
                    {
                        ["previousJob"] = lastRequests.TryGetValue(robot, out var last) ? last.JobNo : ""
                    })),
                DispatchExplanations.PayloadRecoveryFirst => (DispatchSources.System, new DispatchExplanation(DispatchExplanations.PayloadRecoveryFirst,
                    new Dictionary<string, string>
                    {
                        ["openedAt"] = item.Since.ToString("O", CultureInfo.InvariantCulture)
                    })),
                DispatchExplanations.OperatorReserved => (DispatchSources.Operator, new DispatchExplanation(DispatchExplanations.OperatorReserved,
                    new Dictionary<string, string>
                    {
                        ["actor"] = item.ReservedBy?.ToString() ?? "",
                        ["at"] = item.ReservedAt?.ToString("O", CultureInfo.InvariantCulture) ?? ""
                    })),
                _ => (DispatchSources.System, ExplainMatch(item, chosen, window, solution, jobOf, refused, Cost))
            };

            var alternatives = step == DispatchExplanations.LowestScore && solution.Alternatives.Count > 1 && window.Count > 1
                ? solution.Alternatives
                : null;
            picks.Add(new Pick(item, robot, new JobExecutionEngine.PlannedDispatch(
                source, explanation, Outcomes(item, robot, jobOf, refused, context), alternatives)));
        }

        // Recoveries first, then the queue order: the most urgent work starts first.
        var order = items.Select((item, index) => (item.JobId, index)).ToDictionary(x => x.JobId, x => x.index);
        return new DispatchPlan(picks.OrderBy(p => order[p.Item.JobId]).ToList(), items);
    }

    // ------------------------------------------------------------------ work

    private async Task<List<WorkItem>> LoadWorkAsync(CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        var queued = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.QUEUED)
            .Select(j => new
            {
                j.Id, j.JobNo, j.Priority, j.DeadlineAt, j.QueuedAt, j.CreatedAt, j.ProvisioningKey,
                j.ReservedRobotId, j.ReservedBy, j.ReservedAt, j.BlockingReason
            })
            .ToListAsync(cancellationToken);
        var ids = queued.Select(j => j.Id).ToList();
        var requests = (await db.JobContainers.AsNoTracking()
                .Where(c => ids.Contains(c.JobId))
                .Select(c => new { c.JobId, c.TransportRequestId })
                .Distinct()
                .ToListAsync(cancellationToken))
            .GroupBy(c => c.JobId)
            .ToDictionary(g => g.Key, g => (IReadOnlySet<Guid>)g.Select(c => c.TransportRequestId).ToHashSet());

        var secured = engine.RecoveryRequiresSourceSecured;
        var cases = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.Status == JobRecoveryStatuses.Open && c.RescueMode != null
                        && c.Job.Status == JobStatus.RECOVERY_REQUIRED
                        && (!secured || c.Phase == null || c.SourceSecuredAt != null))
            .Select(c => new
            {
                c.JobId, c.Job.JobNo, c.RescueMode, c.RescueRobotId, c.RescueRequestedBy, c.RescueRequestedAt,
                // First come, first served: when the cargo got stuck (a later trip of a split rescue keeps its first case's time).
                OpenedAt = c.ParentCaseId == null
                    ? c.CreatedAt
                    : db.JobRecoveryCases.Where(p => p.Id == c.ParentCaseId).Select(p => p.CreatedAt).FirstOrDefault()
            })
            .ToListAsync(cancellationToken);

        var items = new List<WorkItem>();
        foreach (var c in cases.OrderBy(c => c.OpenedAt).ThenBy(c => c.JobNo, StringComparer.Ordinal))
        {
            try
            {
                var (candidates, endpoint) = await engine.EvaluateRescueAsync(c.JobId, cancellationToken);
                if (endpoint is null)
                {
                    // No free point to bring the cargo to: it waits, and the Administrators hear of it if it lasts.
                    await engine.NoteRecoveryWaitingAsync(c.JobId, RecoveryWaiting.NoFreePoint, cancellationToken);
                    continue;
                }

                // A payload recovery always goes before every queued Job; among recoveries, the one opened first.
                var since = c.OpenedAt == default ? c.RescueRequestedAt ?? now : c.OpenedAt;
                items.Add(new WorkItem(c.JobId, c.JobNo, true, c.RescueMode == RescueModes.Robot ? c.RescueRobotId : null,
                    c.RescueRequestedBy, c.RescueRequestedAt, double.MaxValue, since, "",
                    new HashSet<Guid>(), endpoint, candidates, null));
            }
            catch (AppException ex)
            {
                logger.LogInformation("Dispatch: recovery of {JobNo} not evaluated: {Code}", c.JobNo, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        foreach (var j in queued
                     .Select(j => (Job: j, Score: JobQueuePolicy.Score(j.Priority, j.DeadlineAt, j.QueuedAt ?? j.CreatedAt, now, options.Value)))
                     .OrderByDescending(x => x.Score)
                     .ThenBy(x => x.Job.QueuedAt ?? x.Job.CreatedAt)
                     .ThenBy(x => x.Job.JobNo, StringComparer.Ordinal))
        {
            try
            {
                var candidates = await engine.EvaluateDispatchAsync(j.Job.Id, cancellationToken);
                items.Add(new WorkItem(j.Job.Id, j.Job.JobNo, false, j.Job.ReservedRobotId, j.Job.ReservedBy, j.Job.ReservedAt,
                    j.Score, j.Job.QueuedAt ?? j.Job.CreatedAt, j.Job.ProvisioningKey,
                    requests.TryGetValue(j.Job.Id, out var r) ? r : new HashSet<Guid>(), null, candidates, j.Job.BlockingReason));
            }
            catch (AppException ex)
            {
                logger.LogInformation("Dispatch: {JobNo} not evaluated: {Code}", j.Job.JobNo, ex.Code);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }

        // Payload recoveries first (opened first, first), then the Jobs by queue score (older first on a tie).
        return items
            .OrderByDescending(i => i.Recovery)
            .ThenBy(i => i.Recovery ? i.Since : DateTimeOffset.MinValue)
            .ThenByDescending(i => i.QueueScore)
            .ThenBy(i => i.Since)
            .ThenBy(i => i.JobNo, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>For each robot, the requests of the last Job with cargo it finished (its next trip of the same request comes first).</summary>
    private async Task<Dictionary<Guid, (string JobNo, DateTimeOffset EndedAt, IReadOnlySet<Guid> RequestIds)>> LastRequestsAsync(
        IReadOnlyCollection<Guid> robots, CancellationToken cancellationToken)
    {
        var result = new Dictionary<Guid, (string, DateTimeOffset, IReadOnlySet<Guid>)>();
        if (robots.Count == 0) return result;
        var ended = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt != null && robots.Contains(a.RobotId) && db.JobContainers.Any(c => c.JobId == a.JobId))
            .OrderByDescending(a => a.EndedAt)
            .Select(a => new { a.RobotId, a.JobId, a.Job.JobNo, EndedAt = a.EndedAt!.Value })
            .Take(robots.Count * 10)
            .ToListAsync(cancellationToken);
        foreach (var last in ended.GroupBy(a => a.RobotId).Select(g => g.First()))
        {
            var requests = await db.JobContainers.AsNoTracking()
                .Where(c => c.JobId == last.JobId)
                .Select(c => c.TransportRequestId)
                .Distinct()
                .ToListAsync(cancellationToken);
            result[last.RobotId] = (last.JobNo, last.EndedAt, requests.ToHashSet());
        }

        return result;
    }

    // ------------------------------------------------------------------ matching

    /// <summary>One way of giving the window's work to the free robots: the robot of each item (null: none).</summary>
    public sealed record Matching(IReadOnlyList<Guid?> Robots, double Total, int Count);

    public sealed record Solution(Matching? Best, IReadOnlyList<DispatchAlternative> Alternatives, IReadOnlyList<Matching> All);

    /// <summary>
    /// Every way of giving the window's work to the free robots (each robot once, only where eligible). Valid ones serve
    /// the head of the window whenever any robot can. The best serves the most work, then drives the least in total,
    /// then serves earlier work first.
    /// </summary>
    public static Solution Solve(IReadOnlyList<WorkItem> window, IReadOnlyList<Guid> robots, Func<WorkItem, Guid, double?> cost)
    {
        if (window.Count == 0 || robots.Count == 0) return new Solution(null, [], []);
        var all = new List<Matching>();
        var current = new Guid?[window.Count];
        var used = new bool[robots.Count];
        var headServable = robots.Any(r => cost(window[0], r) is not null);

        void Walk(int i, double total, int count)
        {
            if (i == window.Count)
            {
                if (count > 0 && (!headServable || current[0] is not null)) all.Add(new Matching(current.ToArray(), Math.Round(total, 3), count));
                return;
            }

            for (var r = 0; r < robots.Count; r++)
            {
                if (used[r] || cost(window[i], robots[r]) is not { } c) continue;
                used[r] = true;
                current[i] = robots[r];
                Walk(i + 1, total + c, count + 1);
                used[r] = false;
                current[i] = null;
            }

            Walk(i + 1, total, count);
        }

        Walk(0, 0, 0);
        if (all.Count == 0) return new Solution(null, [], []);
        // The queue decides WHAT goes now (as much work as the robots can take, earlier work first); the matching only
        // decides WHO takes which (the least total). Lab 2026-11-30: ranked by total alone, the 1-container trip of a
        // request jumped the queue ahead of its 3-container trip because its pickup was nearer.
        // Equal totals (two trips from the same place cost the same either way round): the earlier trip, which starts first,
        // goes to the robot nearest to it. Given to the robot behind, that one drove up to the robot standing in front of it,
        // which waited for its turn, and the two had to be parted (prod 2026-12-20 16:39, INBOUND from PARKING-B and -A).
        var order = all
            .OrderByDescending(m => m.Count)
            .ThenBy(Served, StringComparer.Ordinal)
            .ThenBy(m => m.Total);
        for (var i = 0; i < window.Count; i++)
        {
            var at = i;
            order = order.ThenBy(m => m.Robots[at] is { } r ? cost(window[at], r) ?? double.MaxValue : double.MaxValue);
        }

        var ranked = order.ToList();
        var best = ranked[0];
        var alternatives = ranked.Where(m => m.Count == best.Count && Served(m) == Served(best)).Take(3)
            .Select(m => new DispatchAlternative(
                window.Select((item, i) => (item, robot: m.Robots[i]))
                    .Where(x => x.robot is not null)
                    .Select(x => new DispatchPairing(x.item.JobId, x.item.JobNo, x.robot!.Value,
                        x.item.Candidates.FirstOrDefault(c => c.RobotId == x.robot)?.RobotCode ?? "", Math.Round(cost(x.item, x.robot.Value) ?? 0, 3)))
                    .ToList(),
                m.Total,
                ReferenceEquals(m, best)))
            .ToList();
        return new Solution(best, alternatives, ranked);
    }

    /// <summary>Which work of the window a matching serves, earlier work first ("0" served, "1" not): sorts the queue order.</summary>
    public static string Served(Matching matching) => string.Concat(matching.Robots.Select(r => r is null ? '1' : '0'));

    /// <summary>
    /// Why the matching gave this robot to this work: the lowest score; or a robot with a lower score went to other work
    /// (the totals of both pairings); or it was refused at the start (the next one took over).
    /// </summary>
    private static DispatchExplanation ExplainMatch(
        WorkItem item, DispatchCandidate chosen, IReadOnlyList<WorkItem> window, Solution solution,
        IReadOnlyDictionary<Guid, WorkItem> jobOf, IReadOnlyDictionary<Guid, List<(Guid RobotId, string Code)>> refused,
        Func<WorkItem, Guid, double?> cost)
    {
        var lowest = item.Candidates.Where(c => c.Eligible).OrderBy(c => c.Score ?? double.MaxValue)
            .ThenByDescending(c => c.IdleSeconds ?? 0).First();
        if (lowest.RobotId == chosen.RobotId || (lowest.Score ?? 0) >= (chosen.Score ?? 0))
        {
            return new DispatchExplanation(DispatchExplanations.LowestScore);
        }

        if (refused.TryGetValue(item.JobId, out var no) && no.FirstOrDefault(r => r.RobotId == lowest.RobotId) is { RobotId: var refusedRobot } refusal
            && refusedRobot == lowest.RobotId)
        {
            return new DispatchExplanation(DispatchExplanations.Fallback, new Dictionary<string, string>
            {
                ["refusedRobot"] = lowest.RobotCode,
                ["refusedCode"] = refusal.Code,
                ["refusedScore"] = Number(lowest.Score),
                ["chosenScore"] = Number(chosen.Score)
            });
        }

        var values = new Dictionary<string, string>
        {
            ["lowerRobot"] = lowest.RobotCode,
            ["lowerScore"] = Number(lowest.Score),
            ["chosenScore"] = Number(chosen.Score)
        };
        if (jobOf.TryGetValue(lowest.RobotId, out var other))
        {
            values["otherJob"] = other.JobNo;
            values["otherScore"] = Number(cost(other, lowest.RobotId) ?? other.Candidates.FirstOrDefault(c => c.RobotId == lowest.RobotId)?.Score);
        }

        // The totals: what all the work drives as matched, and the best matching where this work had the lower robot.
        var index = window.ToList().FindIndex(w => w.JobId == item.JobId);
        if (solution.Best is { } best && index >= 0)
        {
            values["total"] = Number(best.Total);
            var instead = solution.All
                .Where(m => m.Count == best.Count && Served(m) == Served(best) && m.Robots[index] == lowest.RobotId)
                .OrderBy(m => m.Total)
                .FirstOrDefault();
            if (instead is not null) values["alternativeTotal"] = Number(instead.Total);
        }

        return new DispatchExplanation(DispatchExplanations.Batch, values);
    }

    private static string Number(double? value) => value?.ToString("0.###", CultureInfo.InvariantCulture) ?? "";

    /// <summary>Every candidate of one piece of work with what became of it in this round.</summary>
    private static IReadOnlyList<DispatchCandidate> Outcomes(
        WorkItem item, Guid selected, IReadOnlyDictionary<Guid, WorkItem> jobOf,
        IReadOnlyDictionary<Guid, List<(Guid RobotId, string Code)>> refused, JobExecutionEngine.DispatchContext context) =>
        item.Candidates.Select(c =>
            {
                var refusal = refused.TryGetValue(item.JobId, out var no) ? no.FirstOrDefault(r => r.RobotId == c.RobotId) : default;
                if (c.RobotId == selected) return c with { Outcome = DispatchOutcomes.Selected };
                if (refusal.Code is not null) return c with { Outcome = DispatchOutcomes.RefusedAtStart, OutcomeDetail = refusal.Code };
                if (jobOf.TryGetValue(c.RobotId, out var other) && other.JobId != item.JobId)
                    return c with { Outcome = DispatchOutcomes.AssignedToOther, OutcomeRef = other.JobNo };
                if (!c.Eligible && c.Reasons.Contains(DispatchReasons.ReservedForOther))
                    return c with { Outcome = DispatchOutcomes.HeldFor, OutcomeRef = context.HeldFor.GetValueOrDefault(c.RobotId) };
                return c with { Outcome = c.Eligible ? DispatchOutcomes.NotChosen : DispatchOutcomes.Ineligible };
            })
            .ToList();

    // ------------------------------------------------------------------ what waits

    /// <summary>Why each queued Job still waits, as people read it on the queue (only written when it changed).</summary>
    private async Task NoteWhatWaitsAsync(
        DispatchPlan plan, IReadOnlyDictionary<Guid, List<(Guid RobotId, string Code)>> refused, CancellationToken cancellationToken)
    {
        var considered = plan.Items.Select(i => i.JobId).ToList();
        var running = (await db.Jobs.AsNoTracking()
                .Where(j => j.Status != JobStatus.QUEUED && considered.Contains(j.Id))
                .Select(j => j.Id)
                .ToListAsync(cancellationToken))
            .ToHashSet();
        var givenTo = plan.Picks.Where(p => running.Contains(p.Item.JobId)).ToDictionary(p => p.RobotId, p => p.Item.JobNo);
        await NoteWaitingRecoveriesAsync(plan, refused, cancellationToken);
        foreach (var item in plan.Items.Where(i => !i.Recovery && !running.Contains(i.JobId)))
        {
            string reason;
            if (item.ReservedRobotId is { } named)
            {
                var c = item.Candidates.FirstOrDefault(x => x.RobotId == named);
                reason = $"waits_for_robot: {c?.RobotCode ?? named.ToString()}" + (c is { Reasons.Count: > 0 } ? $" ({string.Join(", ", c.Reasons)})" : "");
            }
            else if (item.Candidates.Where(c => c.Eligible).ToList() is { Count: > 0 } eligible)
            {
                reason = "robots_taken: " + string.Join("; ", eligible.Select(c =>
                    givenTo.TryGetValue(c.RobotId, out var other) ? $"{c.RobotCode} → {other}"
                    : refused.TryGetValue(item.JobId, out var no) && no.FirstOrDefault(r => r.RobotId == c.RobotId) is { Code: { } code } ? $"{c.RobotCode} refused {code}"
                    : $"{c.RobotCode} → earlier work"));
            }
            else
            {
                reason = "no_robot_available: " + (item.Candidates.Count == 0
                    ? "no robot on this map"
                    : string.Join("; ", item.Candidates.Take(5).Select(c => $"{c.RobotCode} {string.Join(", ", c.Reasons)}")));
            }

            reason = reason.Length > 500 ? reason[..500] : reason;
            if (reason == item.BlockingReason) continue;
            var job = await db.Jobs.FirstOrDefaultAsync(j => j.Id == item.JobId && j.Status == JobStatus.QUEUED, cancellationToken);
            if (job is null) continue;
            job.BlockingReason = reason;
            await db.SaveChangesAsync(cancellationToken);
            db.ChangeTracker.Clear();
        }
    }

    /// <summary>
    /// Every recovery that got no robot this round says why (and since when): busy robots finishing earlier work is normal
    /// waiting; no robot that qualifies, or none large enough, goes to the Administrators if it lasts.
    /// </summary>
    private async Task NoteWaitingRecoveriesAsync(
        DispatchPlan plan, IReadOnlyDictionary<Guid, List<(Guid RobotId, string Code)>> refused, CancellationToken cancellationToken)
    {
        var picked = plan.Picks.Where(p => !(refused.TryGetValue(p.Item.JobId, out var no) && no.Any(r => r.RobotId == p.RobotId)))
            .Select(p => p.Item.JobId).ToHashSet();
        var givenTo = plan.Picks.ToDictionary(p => p.RobotId, p => p.Item.JobNo);
        foreach (var item in plan.Items.Where(i => i.Recovery && !picked.Contains(i.JobId)))
        {
            string reason;
            var eligible = item.Candidates.Where(c => c.Eligible).ToList();
            if (eligible.Count > 0)
            {
                reason = RecoveryWaiting.Queued + ": " + string.Join("; ", eligible.Select(c =>
                    givenTo.TryGetValue(c.RobotId, out var other) ? $"{c.RobotCode} → {other}" : $"{c.RobotCode} → earlier work"));
            }
            else if (item.Candidates.Any(c => c.Reasons.Contains(DispatchReasons.ContainerLimitExceeded)
                                              && c.Reasons.All(r => r == DispatchReasons.ContainerLimitExceeded || DispatchReasons.IsWaitable(r)))
                     && !item.Candidates.Any(c => c.Reasons.All(DispatchReasons.IsWaitable)))
            {
                reason = RecoveryWaiting.Capacity + ": no robot carries all of it";
            }
            else if (item.Candidates.Any(c => c.Reasons.Count > 0 && c.Reasons.All(DispatchReasons.IsWaitable)))
            {
                reason = RecoveryWaiting.Busy + ": " + string.Join("; ", item.Candidates.Where(c => c.Reasons.All(DispatchReasons.IsWaitable))
                    .Take(5).Select(c => $"{c.RobotCode} {string.Join(", ", c.Reasons)}"));
            }
            else
            {
                reason = RecoveryWaiting.NoRobot + ": " + (item.Candidates.Count == 0
                    ? "no robot on this map"
                    : string.Join("; ", item.Candidates.Take(5).Select(c => $"{c.RobotCode} {string.Join(", ", c.Reasons)}")));
            }

            try
            {
                await engine.NoteRecoveryWaitingAsync(item.JobId, reason, cancellationToken);
            }
            finally
            {
                db.ChangeTracker.Clear();
            }
        }
    }
}

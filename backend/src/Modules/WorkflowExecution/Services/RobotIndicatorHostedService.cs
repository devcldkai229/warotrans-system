using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// Tells each robot's signal tower what only the Host knows (operator 2026-12-15):
/// <list type="bullet">
/// <item>WAITING_FOR_PEOPLE (yellow, slow blink): its Job waits on a HUMAN_INTERACTION step (load, unload, inspect,
/// plug the charger) — the robot itself only sees that it stands still.</item>
/// <item>FAULT (red): its Job needs recovery.</item>
/// </list>
/// A hint holds <see cref="TtlSeconds"/> on the robot and is renewed every <see cref="RenewSeconds"/>; a cleared hint is
/// sent once. Display only: nothing here moves or holds a robot.
/// </summary>
public sealed class RobotIndicatorHostedService(
    IServiceScopeFactory scopeFactory,
    ILogger<RobotIndicatorHostedService> logger) : BackgroundService
{
    public const int TtlSeconds = 15;
    public const double RenewSeconds = 5;
    private static readonly TimeSpan ScanEvery = TimeSpan.FromSeconds(2);

    private readonly Dictionary<Guid, (string State, string Reason, DateTimeOffset SentAt)> _shown = [];

    public sealed record Fact(Guid RobotId, string State, string Reason);

    /// <summary>One hint per robot: FAULT wins over WAITING_FOR_PEOPLE.</summary>
    public static Dictionary<Guid, (string State, string Reason)> Decide(IEnumerable<Fact> facts)
    {
        var result = new Dictionary<Guid, (string State, string Reason)>();
        foreach (var fact in facts)
        {
            if (!result.TryGetValue(fact.RobotId, out var current) || (fact.State == RobotIndicatorMessage.Fault
                                                                       && current.State != RobotIndicatorMessage.Fault))
            {
                result[fact.RobotId] = (fact.State, fact.Reason);
            }
        }

        return result;
    }

    /// <summary>What to send now: changed or due hints, and a null for each robot whose hint ended.</summary>
    public static List<(Guid RobotId, string? State, string? Reason)> Plan(
        IReadOnlyDictionary<Guid, (string State, string Reason)> wanted,
        IReadOnlyDictionary<Guid, (string State, string Reason, DateTimeOffset SentAt)> shown,
        DateTimeOffset now)
    {
        var sends = new List<(Guid, string?, string?)>();
        foreach (var (robotId, hint) in wanted)
        {
            if (!shown.TryGetValue(robotId, out var last) || last.State != hint.State
                || (now - last.SentAt).TotalSeconds >= RenewSeconds)
            {
                sends.Add((robotId, hint.State, hint.Reason));
            }
        }

        sends.AddRange(shown.Keys.Where(robotId => !wanted.ContainsKey(robotId)).Select(robotId => (robotId, (string?)null, (string?)null)));
        return sends;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await ScanAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogDebug(ex, "Robot indicator scan failed");
            }

            try
            {
                await Task.Delay(ScanEvery, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }
    }

    private async Task ScanAsync(CancellationToken cancellationToken)
    {
        await using var scope = scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<WorkflowExecutionDbContext>();
        var fleet = scope.ServiceProvider.GetRequiredService<IFleetModule>();

        var waiting = await db.JobSteps.AsNoTracking()
            .Where(step => step.Status == JobStepStatus.WAITING && step.StepType == StepType.HUMAN_INTERACTION)
            .Join(db.JobTasks.AsNoTracking(), step => step.JobTaskId, task => task.Id, (step, task) => new { step.WorkflowStepId, task.JobId })
            .Join(db.Jobs.AsNoTracking().Where(job => job.Status == JobStatus.RUNNING), row => row.JobId, job => job.Id,
                (row, job) => new { row.JobId, row.WorkflowStepId })
            .ToListAsync(cancellationToken);
        var faulted = await db.Jobs.AsNoTracking()
            .Where(job => job.Status == JobStatus.RECOVERY_REQUIRED)
            .Select(job => job.Id)
            .ToListAsync(cancellationToken);

        var jobIds = waiting.Select(row => row.JobId).Concat(faulted).Distinct().ToList();
        var robots = jobIds.Count == 0
            ? []
            : await db.JobRobotAssignments.AsNoTracking()
                .Where(a => a.EndedAt == null && jobIds.Contains(a.JobId))
                .Select(a => new { a.JobId, a.RobotId })
                .ToListAsync(cancellationToken);
        var stepIds = waiting.Select(row => row.WorkflowStepId).Distinct().ToList();
        var operations = stepIds.Count == 0
            ? []
            : (await db.WorkflowSteps.AsNoTracking().Where(step => stepIds.Contains(step.Id))
                .Select(step => new { step.Id, step.Config }).ToListAsync(cancellationToken))
                .ToDictionary(step => step.Id, step => step.Config.OperationCode);

        var facts = new List<Fact>();
        foreach (var row in waiting)
        {
            facts.AddRange(robots.Where(r => r.JobId == row.JobId).Select(r => new Fact(
                r.RobotId, RobotIndicatorMessage.WaitingForPeople, operations.GetValueOrDefault(row.WorkflowStepId) ?? "HUMAN_INTERACTION")));
        }

        foreach (var jobId in faulted)
        {
            facts.AddRange(robots.Where(r => r.JobId == jobId)
                .Select(r => new Fact(r.RobotId, RobotIndicatorMessage.Fault, nameof(JobStatus.RECOVERY_REQUIRED))));
        }

        var now = DateTimeOffset.UtcNow;
        foreach (var (robotId, state, reason) in Plan(Decide(facts), _shown, now))
        {
            var sent = await fleet.PublishIndicatorAsync(robotId, state, reason, TtlSeconds, cancellationToken).ConfigureAwait(false);
            if (state is null)
            {
                _shown.Remove(robotId);
            }
            else if (sent)
            {
                if (_shown.GetValueOrDefault(robotId).State != state)
                {
                    logger.LogInformation("Signal tower hint {State} ({Reason}) for robot {RobotId}", state, reason, robotId);
                }

                _shown[robotId] = (state, reason!, now);
            }
        }
    }
}

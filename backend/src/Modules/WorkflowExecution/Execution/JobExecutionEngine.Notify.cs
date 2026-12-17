using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Registry;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// NOTIFY (voice announcement): the assigned robot plays one fixed catalog sentence. Advisory only: it never fails the
/// Job, opens a recovery, moves the robot or touches custody. A command is sent at most once per step run: a lost or
/// late answer is never answered by playing again (the robot may already have spoken).
/// <para>
/// Fire and forget (operator 2026-12-15): the step sends the command and completes at once (notificationStatus SENT),
/// the Job goes on to its next step while the robot speaks (the clips run 5-18 s; waiting for them held every pickup
/// and drop-off that long). The robot plays on its own thread and still takes its next MOVE. What became of the
/// announcement (played, or why not) is written onto the finished step afterwards by <see cref="SettleNotifyOutcomesAsync"/>.
/// </para>
/// </summary>
public sealed partial class JobExecutionEngine
{
    public const string NotifyCommandKey = "notifyCommandId";
    public const string NotifySentAtKey = "notifySentAt";
    public const string NotifyWaitSinceKey = "notifyWaitSince";
    public const string NotifyPurposeKey = "notifyPurpose";

    /// <summary>notificationStatus of a step whose command is out and whose outcome is not known yet.</summary>
    public const string NotifySent = "SENT";

    /// <summary>completionEvidence while the outcome is not known yet.</summary>
    public const string NotifyDispatched = "DISPATCHED";

    /// <summary>What the robot is given to finish playback (longest clip on RBT-002: 17.9 s, plus margin).</summary>
    public const int NotifyPlaybackTimeoutMs = 25_000;

    /// <summary>Host side bound: robot timeout + ACK/link margin. Past it the outcome is recorded as unknown, never re-sent.</summary>
    public const double NotifyResultDeadlineSeconds = NotifyPlaybackTimeoutMs / 1000.0 + 10;

    /// <summary>Finished NOTIFY steps this recent are looked at for their outcome (a Host down longer leaves them SENT).</summary>
    public const double NotifySettleWindowSeconds = 600;

    /// <summary>The final word on an announcement.</summary>
    public sealed record NotifyOutcomeResult(bool Played, string Evidence, string? Provider, string? Warning);

    private async Task<bool> ExecuteNotifyAsync(
        Job job, JobTask task, JobStep step, string stepKey, string purposeCode, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var outputs = new Dictionary<string, JsonElement>(step.OutputValues);

        bool Finish(JobStepStatus status, string notificationStatus, string evidence, string? warning)
        {
            outputs.Remove(WaitUntilKey);
            outputs.Remove(NotifyWaitSinceKey);
            outputs["notificationStatus"] = JsonSerializer.SerializeToElement(notificationStatus);
            outputs["completionEvidence"] = JsonSerializer.SerializeToElement(evidence);
            outputs["notifiedAt"] = JsonSerializer.SerializeToElement(now);
            if (warning is not null)
            {
                outputs["warning"] = JsonSerializer.SerializeToElement(warning);
                logger.LogWarning("Job {JobNo} {StepKey}: NOTIFY {Purpose} skipped: {Warning}", job.JobNo, stepKey, purposeCode, warning);
            }
            else
            {
                logger.LogInformation("Job {JobNo} {StepKey}: NOTIFY {Purpose} sent, the Job goes on while the robot speaks",
                    job.JobNo, stepKey, purposeCode);
            }

            step.OutputValues = outputs;
            SetStepStatus(job, task, step, stepKey, status, now);
            return true;
        }

        outputs[NotifyPurposeKey] = JsonSerializer.SerializeToElement(purposeCode);
        if (!NotifyPurposeCatalog.TryGet(purposeCode, out var purpose))
        {
            // Publish validation refuses this; a hand-edited row still must not stop the cargo.
            return Finish(JobStepStatus.SKIPPED, "SKIPPED", "NOT_TRIGGERED", $"unknown_purpose:{purposeCode}");
        }

        // Already sent (a step left WAITING by the earlier wait-for-the-clip Host): never send again, just go on.
        if (outputs.TryGetValue(NotifyCommandKey, out var sentEl) && sentEl.ValueKind == JsonValueKind.String)
        {
            return Finish(JobStepStatus.COMPLETED, NotifySent, NotifyDispatched, null);
        }

        if (AssignedRobot(job) is not { } robotId)
        {
            return Finish(JobStepStatus.SKIPPED, "SKIPPED", "NOT_TRIGGERED", "no_assigned_robot");
        }

        // No waiting for a motion command still in flight: a robot that is driving refuses the NOTIFY (BUSY) and that is
        // recorded as the outcome; the Job never waits for audio.
        var commandId = await fleet.NotifyAsync(
            new NotifyCommandRequest(
                robotId,
                job.Id,
                step.Id,
                purpose.Code,
                purpose.Text,
                NotifyPurposeCatalog.Locale,
                NotifyPurposeCatalog.CatalogVersion,
                ExecutionAttempt: 1,
                NotifyPlaybackTimeoutMs),
            cancellationToken);
        if (commandId is not { } sent)
        {
            return Finish(JobStepStatus.SKIPPED, "SKIPPED", "NOT_TRIGGERED", "notify_not_sent");
        }

        outputs[NotifyCommandKey] = JsonSerializer.SerializeToElement(sent);
        outputs[NotifySentAtKey] = JsonSerializer.SerializeToElement(now);
        return Finish(JobStepStatus.COMPLETED, NotifySent, NotifyDispatched, null);
    }

    /// <summary>
    /// The outcome of a sent announcement from its command's answer; null while it may still be playing (in flight and
    /// within <see cref="NotifyResultDeadlineSeconds"/> of <paramref name="sentAt"/>).
    /// </summary>
    public static NotifyOutcomeResult? NotifyOutcome(RobotCommandResultSummary? result, DateTimeOffset sentAt, DateTimeOffset now)
    {
        var inFlight = result is null or { Status: "SENT" or "ACKED" or "RUNNING" };
        if (inFlight && (now - sentAt).TotalSeconds < NotifyResultDeadlineSeconds)
        {
            return null;
        }

        return result switch
        {
            null => new NotifyOutcomeResult(false, "UNKNOWN", null, "notify_command_missing"),
            { Status: "SENT" or "ACKED" or "RUNNING" } => new NotifyOutcomeResult(false, "UNKNOWN", null, "notify_result_timeout"),
            { Status: "TIMEOUT" } => new NotifyOutcomeResult(false, "NOT_TRIGGERED", null, "robot_did_not_acknowledge"),
            { Status: "REJECTED" } => new NotifyOutcomeResult(false, "NOT_TRIGGERED", null, $"robot_rejected:{result.ErrorCode ?? "unknown"}"),
            _ => FromResult(result)
        };

        static NotifyOutcomeResult FromResult(RobotCommandResultSummary result)
        {
            string? provider = null;
            string? evidence = null;
            if (!string.IsNullOrWhiteSpace(result.ResultJson))
            {
                try
                {
                    using var doc = JsonDocument.Parse(result.ResultJson);
                    var root = doc.RootElement;
                    if (root.ValueKind == JsonValueKind.Object)
                    {
                        provider = root.TryGetProperty("provider", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
                        evidence = root.TryGetProperty("completionEvidence", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
                    }
                }
                catch (JsonException)
                {
                    // A malformed detail is treated as no detail.
                }
            }

            evidence = evidence is "DEVICE_CONFIRMED_COMPLETED" or "ESTIMATED_COMPLETED" or "NOT_TRIGGERED" or "UNKNOWN" ? evidence : null;
            if (result is { Status: "COMPLETED", Outcome: "SUCCEEDED" } && evidence is "DEVICE_CONFIRMED_COMPLETED" or "ESTIMATED_COMPLETED")
            {
                return new NotifyOutcomeResult(true, evidence, provider, null);
            }

            // The robot's error code says why (VOICE_UNAVAILABLE, VOICE_WRITE_FAILED, ...); without one, its outcome.
            return new NotifyOutcomeResult(false, evidence ?? "UNKNOWN", provider,
                (result.ErrorCode ?? $"voice_{(result.Outcome ?? result.Status).ToLowerInvariant()}").ToLowerInvariant());
        }
    }

    /// <summary>
    /// Writes the outcome onto NOTIFY steps that finished as SENT: notificationStatus COMPLETED (played) or SKIPPED (not
    /// played, with the warning). The step itself stays COMPLETED: the Job went on long ago and never depends on audio.
    /// </summary>
    /// <returns>How many announcements were settled.</returns>
    public async Task<int> SettleNotifyOutcomesAsync(CancellationToken cancellationToken = default)
    {
        var now = DateTimeOffset.UtcNow;
        var from = now.AddSeconds(-NotifySettleWindowSeconds);
        var recent = await db.JobSteps
            .Where(s => s.StepType == StepType.NOTIFY && s.Status == JobStepStatus.COMPLETED && s.CompletedAt != null && s.CompletedAt >= from)
            .ToListAsync(cancellationToken);
        var settled = 0;
        foreach (var step in recent)
        {
            if (!step.OutputValues.TryGetValue("notificationStatus", out var st) || st.ValueKind != JsonValueKind.String
                || st.GetString() != NotifySent
                || !step.OutputValues.TryGetValue(NotifyCommandKey, out var cmd) || cmd.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var sentAt = step.OutputValues.TryGetValue(NotifySentAtKey, out var at) && at.ValueKind == JsonValueKind.String
                ? at.GetDateTimeOffset()
                : step.CompletedAt!.Value;
            var outcome = NotifyOutcome(await fleet.GetCommandResultAsync(cmd.GetGuid(), cancellationToken), sentAt, now);
            if (outcome is null)
            {
                continue;
            }

            var outputs = new Dictionary<string, JsonElement>(step.OutputValues)
            {
                ["notificationStatus"] = JsonSerializer.SerializeToElement(outcome.Played ? "COMPLETED" : "SKIPPED"),
                ["completionEvidence"] = JsonSerializer.SerializeToElement(outcome.Evidence),
                ["notifySettledAt"] = JsonSerializer.SerializeToElement(now)
            };
            if (outcome.Provider is not null)
            {
                outputs["provider"] = JsonSerializer.SerializeToElement(outcome.Provider);
            }

            if (outcome.Warning is not null)
            {
                outputs["warning"] = JsonSerializer.SerializeToElement(outcome.Warning);
                logger.LogWarning("NOTIFY step {StepId}: not played: {Warning}", step.Id, outcome.Warning);
            }
            else
            {
                logger.LogInformation("NOTIFY step {StepId}: played ({Evidence}, {Provider})", step.Id, outcome.Evidence, outcome.Provider ?? "-");
            }

            step.OutputValues = outputs;
            settled++;
        }

        if (settled > 0)
        {
            await db.SaveChangesAsync(cancellationToken);
        }

        return settled;
    }
}

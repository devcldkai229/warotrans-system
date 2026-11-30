using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Operations.Contracts;
using WaroTrans.Operations.Enums;
using WaroTrans.Transportation.Enums;
using WaroTrans.Transportation.IntegrationEvents;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.Host.Realtime;

/// <summary>
/// Turns the few business events someone has to act on into notifications: admins by default, robot problems also to
/// the Technicians of that robot, a step waiting for a person also to Staff. The Host does this because it is the one
/// place that may know about Fleet, WorkflowExecution and Operations together. Anything that is merely progress
/// (a job completing, a step moving on, telemetry) is left to the live pages.
/// </summary>
public sealed class AdminNotificationProducer(
    INotificationService notifications,
    INavigationModule navigation,
    IStaffOperatingWarehouse staffWarehouse,
    ILogger<AdminNotificationProducer> logger,
    WaroTrans.WorkflowExecution.Contracts.IJobStaffVisibility? jobVisibility = null,
    NotificationContext? context = null)
    : IIntegrationEventHandler<JobStatusChanged>,
        IIntegrationEventHandler<RobotConnectivityChanged>,
        IIntegrationEventHandler<RobotCommandLifecycleChanged>,
        IIntegrationEventHandler<RobotBatteryLow>,
        IIntegrationEventHandler<RobotErrorReported>,
        IIntegrationEventHandler<RobotChargeFull>,
        IIntegrationEventHandler<RobotChargingStarted>,
        IIntegrationEventHandler<RobotChargingEnded>,
        IIntegrationEventHandler<JobStepStatusChanged>,
        IIntegrationEventHandler<JobWaitingToStart>,
        IIntegrationEventHandler<JobStepWaitingForPerson>,
        IIntegrationEventHandler<HumanTaskOffered>,
        IIntegrationEventHandler<HumanStepOverdue>,
        IIntegrationEventHandler<TransportRequestProgressed>,
        IIntegrationEventHandler<TransportRequestClosedByOperator>,
        IIntegrationEventHandler<RobotLocalizationUnverified>,
        IIntegrationEventHandler<RobotLocalizationVerified>,
        IIntegrationEventHandler<DispatchReservationDropped>
{
    private const string Job = "JOB";
    private const string Robot = "ROBOT";
    private const string Request = "REQUEST";

    /// <summary>A job in one of these is waiting for an admin; moving on to anything else resolves the notification.</summary>
    private static readonly string[] NeedsAdminStatuses = ["PAUSED", "REASSIGNING", "RECOVERY_REQUIRED"];

    public Task HandleAsync(JobStatusChanged e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var reason = string.IsNullOrWhiteSpace(e.FailureCode) ? null : $" Reason: {e.FailureCode}.";
            NotificationAudience? recoveryAudience = null;
            if (e.Status == "RECOVERY_REQUIRED" && e.MapVersionId is { } mapId
                && await StaffSeesAsync(e.JobId, cancellationToken)
                && await navigation.GetMapVersionAsync(mapId, cancellationToken) is { } map
                && map.WarehouseId == await staffWarehouse.GetOperatingWarehouseIdAsync(cancellationToken))
                recoveryAudience = new NotificationAudience([AppRoles.Admin, AppRoles.Staff, AppRoles.Technician],
                    RobotId: e.RobotId, WarehouseId: map.WarehouseId);
            NotificationDraft? draft = e.Status switch
            {
                "FAILED" => new(NotificationType.ALERT, "JOB_FAILED", $"Job {e.JobNo} failed",
                    $"The job stopped and will not continue.{reason}", Job, e.JobId, $"job:{e.JobId}:FAILED"),
                "PAUSED" => new(NotificationType.WARNING, "JOB_PAUSED", $"Job {e.JobNo} is paused",
                    $"A step failed and the workflow waits for an operator to resume it.{reason}", Job, e.JobId, $"job:{e.JobId}:PAUSED"),
                "REASSIGNING" => new(NotificationType.WARNING, "JOB_REASSIGNING", $"Job {e.JobNo} needs another robot",
                    $"The robot could not finish the job; assign it to a different robot.{reason}", Job, e.JobId, $"job:{e.JobId}:REASSIGNING"),
                "RECOVERY_REQUIRED" => new(NotificationType.ALERT, "JOB_RECOVERY_REQUIRED", $"Job {e.JobNo} needs recovery",
                    $"The robot needs help transferring its cargo.{reason}", "RECOVERY", e.JobId, $"job:{e.JobId}:RECOVERY_REQUIRED",
                    Audience: recoveryAudience),
                _ => null
            };

            if (draft is not null)
            {
                await notifications.PublishAsync(await WithJobContextAsync(draft, e, cancellationToken), cancellationToken);
            }

            // The job moved on (resumed, reassigned, finished): what was waiting for an admin no longer is.
            foreach (var waiting in NeedsAdminStatuses.Where(status => status != e.Status))
            {
                await notifications.ResolveAsync($"job:{e.JobId}:{waiting}", cancellationToken);
            }

            if (e.Status is not ("CREATED" or "QUEUED"))
            {
                await notifications.ResolveAsync($"job:{e.JobId}:unstarted", cancellationToken);
            }
        });

    public Task HandleAsync(RobotConnectivityChanged e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var key = $"robot:{e.RobotId}:offline";
            if (e.IsOnline)
            {
                await notifications.ResolveAsync(key, cancellationToken);
                return;
            }

            var b = new NotificationContext.Builder();
            b.Line("No heartbeat from the robot. A job it was running may need to be reassigned.");
            if (context is not null && await context.RobotAsync(e.RobotId, cancellationToken) is { } facts)
            {
                await context.DescribeRobotAsync(b, facts, cancellationToken);
                b.Line(facts.Job is null
                    ? "Check its power and Wi-Fi."
                    : "Check its power and Wi-Fi. If it does not come back, its Job needs recovery.");
            }
            else
            {
                b.Robot(e.RobotCode);
            }

            await notifications.PublishAsync(
                new NotificationDraft(
                    NotificationType.WARNING,
                    "ROBOT_OFFLINE",
                    $"Robot {e.RobotCode} went offline",
                    b.Content,
                    Robot,
                    e.RobotId,
                    key,
                    Audience: NotificationAudience.RobotCare(e.RobotId),
                    Links: b.Links),
                cancellationToken);
        });

    public Task HandleAsync(RobotCommandLifecycleChanged e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            // OFFLINE_ABORT is not reported: the robot going offline already has its own notification.
            NotificationDraft? draft = e.Phase switch
            {
                RobotCommandLifecycleChanged.Phases.AckTimeout => new(
                    NotificationType.WARNING, "ROBOT_COMMAND_TIMEOUT", $"Robot {e.RobotCode} did not answer a command",
                    $"The {e.Type} command timed out waiting for the robot to acknowledge it.",
                    Robot, e.RobotId, $"robot:{e.RobotId}:command:{e.Phase}", Audience: NotificationAudience.RobotCare(e.RobotId)),
                RobotCommandLifecycleChanged.Phases.AckRejected => new(
                    NotificationType.WARNING, "ROBOT_COMMAND_REJECTED", $"Robot {e.RobotCode} rejected a command",
                    $"The {e.Type} command was refused{(string.IsNullOrWhiteSpace(e.ErrorCode) ? "" : $" ({e.ErrorCode})")}.",
                    Robot, e.RobotId, $"robot:{e.RobotId}:command:{e.Phase}", Audience: NotificationAudience.RobotCare(e.RobotId)),
                _ => null
            };

            if (draft is not null)
            {
                var b = new NotificationContext.Builder();
                b.Line(draft.Content);
                if (e.Phase == RobotCommandLifecycleChanged.Phases.AckRejected)
                    b.Line(NotificationContext.RejectMeaning(e.ErrorCode));
                if (context is not null) await context.DescribeStepAsync(b, e.JobStepId, cancellationToken);
                b.Line(e.Phase == RobotCommandLifecycleChanged.Phases.AckTimeout
                    ? "The robot may be overloaded or its Wi-Fi weak: check its connection and health."
                    : null);
                b.Robot(e.RobotCode);
                await notifications.PublishAsync(draft with { Content = b.Content, Links = b.Links }, cancellationToken);
            }
        });

    public Task HandleAsync(RobotBatteryLow e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var b = new NotificationContext.Builder();
            b.Line($"{e.BatteryPercent:0}% left and the robot is not charging.");
            if (context is not null && await context.RobotAsync(e.RobotId, cancellationToken) is { } facts)
            {
                b.Line(facts.Place);
                if (facts.Job is { } job)
                {
                    b.Line($"It holds Job {job.JobNo} ({job.Status}).");
                    await context.DescribeJobLinksAsync(b, job, cancellationToken);
                }
            }

            b.Line("Send it to the charger when it is free.");
            b.Robot(e.RobotCode);
            await notifications.PublishAsync(
                new NotificationDraft(
                    NotificationType.WARNING,
                    "ROBOT_BATTERY_LOW",
                    $"Robot {e.RobotCode} battery is low",
                    b.Content,
                    Robot,
                    e.RobotId,
                    $"robot:{e.RobotId}:battery",
                    Audience: NotificationAudience.RobotCare(e.RobotId),
                    Links: b.Links),
                cancellationToken);
        });

    /// <summary>Manual charging: the battery is full and a person has to unplug the charger (then confirm it).</summary>
    public Task HandleAsync(RobotChargeFull e, CancellationToken cancellationToken = default) =>
        SafelyAsync(() => notifications.PublishAsync(
            new NotificationDraft(
                e.Reminder ? NotificationType.WARNING : NotificationType.INFO,
                e.Reminder ? "ROBOT_CHARGER_STILL_PLUGGED" : "ROBOT_CHARGE_FULL",
                e.Reminder ? $"Robot {e.RobotCode} is still on the charger" : $"Robot {e.RobotCode} is fully charged",
                e.BatteryPercent is { } percent
                    ? $"Battery {percent:0}%. Unplug the charger, then confirm it on the robot page."
                    : "Unplug the charger, then confirm it on the robot page.",
                Robot,
                e.RobotId,
                e.Reminder ? $"robot:{e.RobotId}:charge-full:reminder" : $"robot:{e.RobotId}:charge-full",
                OncePerSituation: true,
                Audience: NotificationAudience.RobotCare(e.RobotId)),
            cancellationToken));

    /// <summary>Plugged in: the "battery low" alert is over.</summary>
    public Task HandleAsync(RobotChargingStarted e, CancellationToken cancellationToken = default) =>
        SafelyAsync(() => notifications.ResolveAsync($"robot:{e.RobotId}:battery", cancellationToken));

    /// <summary>Unplugged: the "fully charged" notifications are over.</summary>
    public Task HandleAsync(RobotChargingEnded e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            await notifications.ResolveAsync($"robot:{e.RobotId}:charge-full", cancellationToken);
            await notifications.ResolveAsync($"robot:{e.RobotId}:charge-full:reminder", cancellationToken);
        });

    private async Task<bool> StaffSeesAsync(Guid jobId, CancellationToken cancellationToken) =>
        jobVisibility is null || await jobVisibility.IsStaffVisibleAsync(jobId, cancellationToken);

    /// <summary>Someone on the floor: Admins and Staff, or Admins only for a Job hidden from Staff (robot care).</summary>
    private async Task<NotificationAudience> FloorAsync(Guid jobId, CancellationToken cancellationToken) =>
        await StaffSeesAsync(jobId, cancellationToken) ? NotificationAudience.Floor : NotificationAudience.Admins;

    /// <summary>Semantic traffic: after a restart the robot's pose could not be confirmed; it gets no work until localized.</summary>
    public Task HandleAsync(RobotLocalizationUnverified e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var b = new NotificationContext.Builder();
            b.Line($"After a restart its pose could not be confirmed (its scan matched nothing for sure: {e.Failure}).");
            b.Line("It takes no new work until a person localizes it: open the robot, pick one of its suggested poses or set its pose on the map.");
            b.Robot(e.RobotCode);
            await notifications.PublishAsync(
                new NotificationDraft(
                    NotificationType.WARNING,
                    "ROBOT_LOCALIZATION_UNVERIFIED",
                    $"Robot {e.RobotCode} needs to be localized",
                    b.Content,
                    Robot,
                    e.RobotId,
                    $"robot:{e.RobotId}:localization",
                    OncePerSituation: true,
                    Audience: NotificationAudience.RobotCare(e.RobotId),
                    Links: b.Links),
                cancellationToken);
        });

    public Task HandleAsync(RobotLocalizationVerified e, CancellationToken cancellationToken = default) =>
        SafelyAsync(() => notifications.ResolveAsync($"robot:{e.RobotId}:localization", cancellationToken));

    /// <summary>A robot a person named for waiting work cannot take it: a Job goes back to the system, a recovery waits for a person.</summary>
    public Task HandleAsync(DispatchReservationDropped e, CancellationToken cancellationToken = default) =>
        SafelyAsync(() => notifications.PublishAsync(
            new NotificationDraft(
                NotificationType.WARNING,
                e.Recovery ? "RECOVERY_ROBOT_DROPPED" : "JOB_RESERVATION_DROPPED",
                e.Recovery ? $"Job {e.JobNo}: robot {e.RobotCode} cannot fetch the cargo" : $"Job {e.JobNo} no longer waits for {e.RobotCode}",
                e.Recovery
                    ? $"The robot named for the recovery cannot take it ({e.Reason}). Choose again: let the system choose, or name another robot."
                    : $"The robot named for this Job cannot take it ({e.Reason}). The system chooses its robot now.",
                e.Recovery ? "RECOVERY" : Job,
                e.JobId,
                $"job:{e.JobId}:reservation-dropped:{e.RobotId}",
                Audience: e.Recovery ? NotificationAudience.Floor : null),
            cancellationToken));

    public Task HandleAsync(RobotErrorReported e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var b = new NotificationContext.Builder();
            b.Line($"Error code: {e.ErrorCode}.");
            if (context is not null && await context.RobotAsync(e.RobotId, cancellationToken) is { } facts)
                await context.DescribeRobotAsync(b, facts, cancellationToken);
            b.Line("Open its Technical page for the health of its sensors and Nav2.");
            b.Robot(e.RobotCode);
            await notifications.PublishAsync(
                new NotificationDraft(
                    NotificationType.ALERT,
                    "ROBOT_ERROR",
                    $"Robot {e.RobotCode} reported an error",
                    b.Content,
                    Robot,
                    e.RobotId,
                    $"robot:{e.RobotId}:error:{e.ErrorCode}",
                    Audience: NotificationAudience.RobotCare(e.RobotId),
                    Links: b.Links),
                cancellationToken);
        });

    public Task HandleAsync(JobStepStatusChanged e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            // The step was confirmed, failed or cancelled: nobody is being waited for any more.
            if (e.Status != "WAITING")
            {
                await notifications.ResolveAsync($"step:{e.JobStepId}:person", cancellationToken);
                await notifications.ResolveAsync($"step:{e.JobStepId}:overdue", cancellationToken);
                await notifications.ResolveAsync($"step:{e.JobStepId}:offered", cancellationToken);
            }
        });

    public Task HandleAsync(JobWaitingToStart e, CancellationToken cancellationToken = default) =>
        SafelyAsync(() => notifications.PublishAsync(
            new NotificationDraft(
                NotificationType.WARNING,
                "JOB_NOT_STARTED",
                $"Job {e.JobNo} has not been started",
                $"It has been waiting {Waited(e.WaitingSince)} for a robot. Run it on a robot from its job page.",
                Job,
                e.JobId,
                $"job:{e.JobId}:unstarted",
                OncePerSituation: true),
            cancellationToken));

    public Task HandleAsync(HumanTaskOffered e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () => await notifications.PublishAsync(
            new NotificationDraft(
                NotificationType.WARNING,
                "HUMAN_TASK_OFFERED",
                $"Job {e.JobNo} needs someone to take over",
                $"Nobody holds the step \"{e.StepName}\" any more. Anyone on the floor can take it.",
                Job,
                e.JobId,
                $"step:{e.JobStepId}:offered",
                OncePerSituation: true,
                Audience: await FloorAsync(e.JobId, cancellationToken)),
            cancellationToken));

    public Task HandleAsync(HumanStepOverdue e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () => await notifications.PublishAsync(
            new NotificationDraft(
                NotificationType.WARNING,
                "HUMAN_STEP_OVERDUE",
                $"Job {e.JobNo} is overdue at a handover",
                $"The step \"{e.StepName}\" passed its deadline. The robot is still waiting there; someone has to go or take it over.",
                Job,
                e.JobId,
                $"step:{e.JobStepId}:overdue",
                OncePerSituation: true,
                Audience: await FloorAsync(e.JobId, cancellationToken)),
            cancellationToken));

    public Task HandleAsync(JobStepWaitingForPerson e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () => await notifications.PublishAsync(
            new NotificationDraft(
                NotificationType.WARNING,
                "JOB_STEP_WAITING_FOR_PERSON",
                $"Job {e.JobNo} is waiting for a person",
                $"The step \"{e.StepName}\" needs someone to confirm it and has waited {Waited(e.WaitingSince)}.",
                Job,
                e.JobId,
                $"step:{e.JobStepId}:person",
                OncePerSituation: true,
                // Someone on the floor has to confirm it: Staff hear about it too.
                Audience: await FloorAsync(e.JobId, cancellationToken)),
            cancellationToken));

    public Task HandleAsync(TransportRequestProgressed e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            switch (e.Status)
            {
                case TransportRequestStatus.FAILED:
                    // Every container failed: the earlier "some containers failed" is superseded by this one.
                    await notifications.ResolveAsync($"request:{e.RequestId}:partial", cancellationToken);
                    await notifications.PublishAsync(
                        new NotificationDraft(
                            NotificationType.ALERT,
                            "REQUEST_FAILED",
                            $"Transport request {e.RequestCode} failed",
                            $"None of its {e.TotalDetails} container(s) could be delivered.",
                            Request,
                            e.RequestId,
                            $"request:{e.RequestId}:failed",
                            OncePerSituation: true),
                        cancellationToken);
                    break;

                // PARTIALLY_COMPLETED also covers "one container delivered, the rest still moving"; only a failure is news.
                case TransportRequestStatus.PARTIALLY_COMPLETED when e.FailedDetails > 0:
                    await notifications.PublishAsync(
                        new NotificationDraft(
                            NotificationType.WARNING,
                            "REQUEST_PARTIALLY_FAILED",
                            $"Transport request {e.RequestCode} has failed containers",
                            $"{e.FailedDetails} of {e.TotalDetails} container(s) failed, {e.CompletedDetails} delivered.",
                            Request,
                            e.RequestId,
                            $"request:{e.RequestId}:partial",
                            OncePerSituation: true),
                        cancellationToken);
                    break;

                case TransportRequestStatus.COMPLETED:
                    await notifications.ResolveAsync($"request:{e.RequestId}:partial", cancellationToken);
                    await notifications.ResolveAsync($"request:{e.RequestId}:recovery", cancellationToken);
                    break;

                // A cancelled request whose cargo has been recovered: nobody has to act on it any more.
                case TransportRequestStatus.CANCELLED or TransportRequestStatus.PARTIALLY_COMPLETED or TransportRequestStatus.FAILED:
                    await notifications.ResolveAsync($"request:{e.RequestId}:recovery", cancellationToken);
                    break;
            }
        });

    /// <summary>TRN-01 / TRN-02: the requester hears that their request was closed and why; cargo left on a robot is the floor's job.</summary>
    public Task HandleAsync(TransportRequestClosedByOperator e, CancellationToken cancellationToken = default) =>
        SafelyAsync(async () =>
        {
            var rejected = e.Status == TransportRequestStatus.REJECTED;
            if (e.ActorId != e.RequestedBy)
            {
                await notifications.PublishAsync(
                    new NotificationDraft(
                        rejected ? NotificationType.WARNING : NotificationType.INFO,
                        rejected ? "REQUEST_REJECTED" : "REQUEST_CANCELLED",
                        $"Transport request {e.RequestCode} was {(rejected ? "rejected" : "cancelled")}",
                        $"Reason: {e.Reason}",
                        Request,
                        e.RequestId,
                        $"request:{e.RequestId}:{(rejected ? "rejected" : "cancelled")}",
                        OncePerSituation: true,
                        Audience: NotificationAudience.Person(e.RequestedBy)),
                    cancellationToken);
            }

            if (e.ContainersInRecovery > 0)
            {
                await notifications.PublishAsync(
                    new NotificationDraft(
                        NotificationType.ALERT,
                        "REQUEST_CANCEL_RECOVERY",
                        $"Cancelled request {e.RequestCode} still has cargo on a robot",
                        $"{e.ContainersInRecovery} container(s) are on a robot. Unload them and cancel the Job, or resume it to deliver them.",
                        Request,
                        e.RequestId,
                        $"request:{e.RequestId}:recovery",
                        OncePerSituation: true,
                        Audience: NotificationAudience.Floor),
                    cancellationToken);
            }
        });

    /// <summary>A Job notification also says which robot and where, and links the robot, the request and its replay.</summary>
    private async Task<NotificationDraft> WithJobContextAsync(NotificationDraft draft, JobStatusChanged e, CancellationToken cancellationToken)
    {
        if (context is null) return draft;
        var b = new NotificationContext.Builder();
        b.Line(draft.Content);
        if (e.RobotId is { } robotId && await context.RobotAsync(robotId, cancellationToken) is { } facts)
        {
            b.Line($"Robot {facts.Robot.Code}.");
            b.Line(facts.Place);
            if (facts.Robot.BatteryPercent is { } battery)
                b.Line(string.Create(System.Globalization.CultureInfo.InvariantCulture, $"Battery {battery:0}%."));
            if (!facts.Robot.IsOnline) b.Line("The robot is offline.");
            else if (facts.Robot.MotionHeld) b.Line("The robot holds motion (stopped).");
            b.Robot(facts.Robot.Code);
        }

        if (await context.JobAsync(e.JobId, cancellationToken) is { } job)
            await context.DescribeJobLinksAsync(b, job, cancellationToken);
        return draft with { Content = b.Content, Links = b.Links };
    }

    /// <summary>"12 min", "3 h 05 min" or "8 days": how long something has waited, in the unit that reads naturally.</summary>
    internal static string Waited(DateTimeOffset since)
    {
        var waited = DateTimeOffset.UtcNow - since;
        var minutes = Math.Max(0, (int)waited.TotalMinutes);
        if (minutes < 60) return $"{minutes} min";
        if (minutes < 48 * 60) return $"{minutes / 60} h {minutes % 60:00} min";
        return $"{(int)waited.TotalDays} days";
    }

    // A notification is a side effect of the event: if it cannot be stored (the database is down) the job or robot
    // update that raised the event must still go through, so a failure is logged and swallowed.
    private async Task SafelyAsync(Func<Task> work)
    {
        try
        {
            await work();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Could not create an admin notification");
        }
    }
}

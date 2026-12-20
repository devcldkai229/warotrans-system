using Microsoft.EntityFrameworkCore;
using MongoDB.Driver;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Operations.Documents;
using WaroTrans.Operations.Persistence;
using WaroTrans.Warehouse.Persistence;

namespace WaroTrans.Host.Maintenance;

/// <summary>What one container reset removed.</summary>
public sealed record ContainerResetResult(
    int Containers,
    int TransportRequests,
    int Jobs,
    int StockVouchers,
    long Issues,
    long Notifications);

/// <summary>
/// <c>POST /api/admin/containers/reset</c> (Admin): puts every container back to CREATED, as if it had just been labelled,
/// and deletes what happened to them since: the transport requests and jobs that carried them (with their steps, robot
/// assignments, recovery cases, cancellations and stock postings), their stock vouchers (inbound and others), their
/// movements and the stock counted on shelves, plus the issues and notifications about those requests, jobs and
/// containers. For demos with the same physical boxes, run after run.
/// <para>
/// Crosses modules on purpose (one database, one transaction), so it lives in the Host. Refused while any of that work
/// still runs (a request or job not finished, a recovery case open, a robot reserved or executing): cancel it first.
/// Evidence recordings (Recorder database) are kept.
/// </para>
/// </summary>
public static class ContainerResetEndpoints
{
    private const string Prepare = """
        CREATE TEMP TABLE rs_container ON COMMIT DROP AS SELECT id FROM warehouse.containers;
        CREATE TEMP TABLE rs_tr ON COMMIT DROP AS
          SELECT DISTINCT transport_request_id AS id FROM transportation.transport_request_details
           WHERE container_id IN (SELECT id FROM rs_container)
          UNION SELECT DISTINCT transport_request_id FROM execution.job_containers
           WHERE container_id IN (SELECT id FROM rs_container) AND transport_request_id IS NOT NULL;
        CREATE TEMP TABLE rs_job ON COMMIT DROP AS
          SELECT DISTINCT job_id AS id FROM execution.job_containers
           WHERE container_id IN (SELECT id FROM rs_container) OR transport_request_id IN (SELECT id FROM rs_tr);
        CREATE TEMP TABLE rs_voucher ON COMMIT DROP AS
          SELECT DISTINCT stock_voucher_id AS id FROM warehouse.stock_voucher_lines
           WHERE container_id IN (SELECT id FROM rs_container)
          UNION SELECT inbound_stock_voucher_id FROM warehouse.containers WHERE inbound_stock_voucher_id IS NOT NULL
          UNION SELECT creation_stock_voucher_id FROM warehouse.containers WHERE creation_stock_voucher_id IS NOT NULL;
        """;

    private const string Busy = """
        SELECT 'request ' || request_code FROM transportation.transport_requests r
         WHERE id IN (SELECT id FROM rs_tr) AND status IN ('SUBMITTED','QUEUED','IN_PROGRESS','CANCELLING')
           -- Open only because containers wait at the quality inspection: nothing runs, the reset clears them too.
           AND NOT (EXISTS (SELECT 1 FROM transportation.transport_request_details d
                             WHERE d.transport_request_id = r.id AND d.status = 'INSPECTION_HOLD')
                AND NOT EXISTS (SELECT 1 FROM transportation.transport_request_details d
                             WHERE d.transport_request_id = r.id
                               AND d.status NOT IN ('INSPECTION_HOLD','COMPLETED','FAILED','CANCELLED')))
        UNION ALL
        SELECT 'job ' || job_no FROM execution.jobs
         WHERE id IN (SELECT id FROM rs_job) AND status NOT IN ('COMPLETED','FAILED','CANCELLED')
        UNION ALL
        SELECT 'recovery case of job ' || j.job_no FROM execution.job_recovery_cases c JOIN execution.jobs j ON j.id = c.job_id
         WHERE c.job_id IN (SELECT id FROM rs_job) AND c.status IN ('OPEN','TARGET_ASSIGNED')
        UNION ALL
        SELECT 'robot ' || code || ' (' || status || ')' FROM fleet.robots WHERE status IN ('RESERVED','EXECUTING')
        LIMIT 5
        """;

    private const string Wipe = """
        -- Fleet history that points at the jobs
        DELETE FROM fleet.robot_commands WHERE job_step_id IN (
          SELECT s.id FROM execution.job_steps s JOIN execution.job_tasks t ON t.id = s.job_task_id WHERE t.job_id IN (SELECT id FROM rs_job))
          OR job_assignment_id IN (SELECT id FROM fleet.job_assignments WHERE job_id IN (SELECT id FROM rs_job));
        DELETE FROM fleet.dispatch_decisions WHERE job_id IN (SELECT id FROM rs_job);
        DELETE FROM fleet.job_assignments WHERE job_id IN (SELECT id FROM rs_job);
        DELETE FROM fleet.robot_pose_samples WHERE job_id IN (SELECT id FROM rs_job);
        UPDATE fleet.robot_state_events SET job_id = NULL WHERE job_id IN (SELECT id FROM rs_job);
        UPDATE fleet.robot_positioning_intents SET yield_to_job_id = NULL WHERE yield_to_job_id IN (SELECT id FROM rs_job);
        UPDATE fleet.technical_tickets SET job_id = NULL WHERE job_id IN (SELECT id FROM rs_job);
        -- Jobs (tasks, steps, handovers, job containers, recovery cases and robot assignments cascade)
        DELETE FROM execution.stock_handover_outbox
         WHERE job_id IN (SELECT id FROM rs_job) OR transport_request_id IN (SELECT id FROM rs_tr)
            OR container_id IN (SELECT id FROM rs_container);
        DELETE FROM execution.recovery_discrepancies WHERE job_id IN (SELECT id FROM rs_job);
        DELETE FROM execution.cargo_transfer_records WHERE job_id IN (SELECT id FROM rs_job);
        DELETE FROM execution.recovery_case_events WHERE job_id IN (SELECT id FROM rs_job);
        DELETE FROM execution.jobs WHERE id IN (SELECT id FROM rs_job);
        -- Transport requests (details and cancellation items cascade)
        DELETE FROM transportation.stock_postings
         WHERE transport_request_id IN (SELECT id FROM rs_tr) OR job_id IN (SELECT id FROM rs_job);
        DELETE FROM transportation.transport_cancellations WHERE transport_request_id IN (SELECT id FROM rs_tr);
        DELETE FROM transportation.transport_requests WHERE id IN (SELECT id FROM rs_tr);
        -- Warehouse: movements, vouchers, shelf stock, then the containers themselves
        DELETE FROM warehouse.container_movements WHERE container_id IN (SELECT id FROM rs_container);
        UPDATE warehouse.containers SET
          status = 'CREATED', inbound_stock_voucher_id = NULL, creation_stock_voucher_id = NULL,
          inventory_storage_location_id = NULL, inventory_level_no = NULL,
          current_storage_location_id = NULL, current_level_no = NULL, current_endpoint_id = NULL,
          hold_reason_code = NULL, hold_issue_id = NULL, held_at = NULL, hold_endpoint_id = NULL,
          updated_at = now()
         WHERE id IN (SELECT id FROM rs_container);
        DELETE FROM warehouse.stock_voucher_lines WHERE stock_voucher_id IN (SELECT id FROM rs_voucher)
           OR container_id IN (SELECT id FROM rs_container);
        DELETE FROM warehouse.stock_vouchers WHERE id IN (SELECT id FROM rs_voucher);
        DELETE FROM warehouse.inventory_stocks;
        """;

    public static IEndpointRouteBuilder MapContainerResetEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapPost("/api/admin/containers/reset", async (
                WarehouseDbContext db, OperationsMongoContext mongo, IAuditTrail audit, ILoggerFactory loggers,
                CancellationToken cancellationToken) =>
            {
                var result = await ResetAsync(db, mongo, cancellationToken);
                loggers.CreateLogger(typeof(ContainerResetEndpoints)).LogWarning(
                    "Containers reset: {Containers} containers to CREATED, {Requests} requests, {Jobs} jobs, {Vouchers} vouchers, {Issues} issues, {Notifications} notifications deleted",
                    result.Containers, result.TransportRequests, result.Jobs, result.StockVouchers, result.Issues, result.Notifications);
                await audit.RecordAsync(new AuditEntry("container.reset_all", "CONTAINER", null, After: new Dictionary<string, object?>
                {
                    ["containers"] = result.Containers,
                    ["transportRequests"] = result.TransportRequests,
                    ["jobs"] = result.Jobs,
                    ["stockVouchers"] = result.StockVouchers,
                    ["issues"] = result.Issues,
                    ["notifications"] = result.Notifications,
                }), cancellationToken);
                return Results.Ok(result);
            })
            .RequireRoles(AppRoles.Admin)
            .WithTags("Containers")
            .WithName("ResetContainers")
            .WithSummary("Every container back to CREATED; its requests, jobs, vouchers, movements, issues and notifications deleted");
        return endpoints;
    }

    private static async Task<ContainerResetResult> ResetAsync(WarehouseDbContext db, OperationsMongoContext mongo, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // One reset at a time (and never beside another writer of the same rows that takes this lock).
        await db.Database.ExecuteSqlRawAsync("SELECT pg_advisory_xact_lock(hashtextextended('container-reset', 0))", ct);
        await db.Database.ExecuteSqlRawAsync(Prepare, ct);

        var busy = await db.Database.SqlQueryRaw<string>($"SELECT x AS \"Value\" FROM ({Busy}) AS b(x)").ToListAsync(ct);
        if (busy.Count > 0)
        {
            throw new ConflictException(
                $"Still running: {string.Join(", ", busy)}. Finish or cancel it before resetting the containers.",
                "container_reset_busy");
        }

        var containerIds = await db.Database.SqlQueryRaw<Guid>("SELECT id AS \"Value\" FROM rs_container").ToListAsync(ct);
        var requestIds = await db.Database.SqlQueryRaw<Guid>("SELECT id AS \"Value\" FROM rs_tr").ToListAsync(ct);
        var jobIds = await db.Database.SqlQueryRaw<Guid>("SELECT id AS \"Value\" FROM rs_job").ToListAsync(ct);
        var vouchers = await db.Database.SqlQueryRaw<int>("SELECT count(*)::int AS \"Value\" FROM rs_voucher").SingleAsync(ct);

        await db.Database.ExecuteSqlRawAsync(Wipe, ct);
        await tx.CommitAsync(ct);

        // Mongo after the commit: an issue about a deleted job is noise, but a failure here must not undo the reset.
        var ids = containerIds.Concat(requestIds).Concat(jobIds).ToHashSet();
        var issueFilter = Builders<IssueReport>.Filter.Or(
            Builders<IssueReport>.Filter.In(i => i.ContainerId, containerIds.Select(id => (Guid?)id)),
            Builders<IssueReport>.Filter.In(i => i.TransportRequestId, requestIds.Select(id => (Guid?)id)),
            Builders<IssueReport>.Filter.In(i => i.JobId, jobIds.Select(id => (Guid?)id)));
        var issues = await mongo.IssueReports.DeleteManyAsync(issueFilter, ct);
        var notifications = await mongo.Notifications.DeleteManyAsync(
            Builders<Notification>.Filter.In(n => n.RelatedEntity!.Id, ids), ct);

        return new ContainerResetResult(containerIds.Count, requestIds.Count, jobIds.Count, vouchers,
            issues.DeletedCount, notifications.DeletedCount);
    }
}

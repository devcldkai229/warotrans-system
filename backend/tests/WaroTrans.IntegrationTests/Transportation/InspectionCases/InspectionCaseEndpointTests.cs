using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.IntegrationTests.Identity;
using WaroTrans.IntegrationTests.Infrastructure;
using WaroTrans.IntegrationTests.WorkflowExecution.StandardWorkflows;
using WaroTrans.Navigation.Persistence;
using WaroTrans.Transportation.Entities;
using WaroTrans.Transportation.Enums;
using WaroTrans.Transportation.Persistence;
using WaroTrans.Warehouse.Entities;
using WaroTrans.Warehouse.Enums;
using WaroTrans.Warehouse.Persistence;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Seeding;

namespace WaroTrans.IntegrationTests.Transportation.InspectionCases;

/// <summary>
/// A container that failed the quality inspection, on Postgres and Mongo: held there with its request open, reported with
/// photos, then carried by hand or by a robot in a new Job of the same request, or taken out of the stock.
/// </summary>
[Collection(IntegrationCollection.Name)]
public sealed class InspectionCaseEndpointTests(WaroTransWebApplicationFactory factory) : IntegrationTestBase(factory)
{
    private const string Requests = "/api/transportation/transport-requests";
    private const string Cases = "/api/transportation/inspection-cases";
    private IServiceProvider Services => Factory.Services;

    [Fact]
    public async Task A_failed_container_keeps_its_request_open_until_it_is_carried_to_its_shelf_by_hand()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect);
        Assert.Equal(("IN_PROGRESS", "INSPECTION_HOLD"), await StatusAsync(run));
        var found = await CaseAsync(run);
        Assert.Equal("AWAITING_REPORT", found.GetProperty("status").GetString());
        Assert.Equal(["REPORT"], Actions(found));

        // Nothing leaves before its report, and no report without both photos or with another box's label.
        await RefusedAsync(HandCarry(run, run.Seed.DestinationLocationId), "inspection_case_not_cleared");
        await RefusedAsync(Report(run, "REPACK", barcode: "OTHER"), "inspection_barcode_mismatch");
        await RefusedAsync(Report(run, "REPACK"), "inspection_photo_before_missing");
        await PhotoAsync(run, "BEFORE");
        await RefusedAsync(Report(run, "REPACK"), "inspection_photo_after_missing");
        await PhotoAsync(run, "AFTER");
        await RefusedAsync(Report(run, "ADJUST_QUANTITY"), "inspection_disposition_not_allowed");

        var cleared = await OkAsync(Report(run, "REPACK"));
        Assert.Equal("CLEARED", cleared.GetProperty("status").GetString());
        Assert.Equal(["HAND_CARRY", "REDELIVER"], Actions(cleared));
        var issue = await Client.GetFromJsonAsync<JsonElement>($"/api/operations/issues/{cleared.GetProperty("issueId").GetGuid()}");
        Assert.Equal("RESOLVED", issue.GetProperty("status").GetString());

        var closed = await OkAsync(HandCarry(run, run.Seed.DestinationLocationId));
        Assert.Equal("CLOSED", closed.GetProperty("status").GetString());
        Assert.Equal("DELIVERED", closed.GetProperty("outcome").GetString());
        Assert.Equal(("COMPLETED", "COMPLETED"), await StatusAsync(run));
        var box = await BoxAsync(run);
        Assert.Equal((ContainerStatus.STORED, run.Seed.DestinationLocationId), (box.Status, box.CurrentStorageLocationId!.Value));
    }

    [Fact]
    public async Task A_robot_fetches_it_in_a_new_job_of_the_same_request_and_never_in_two_at_once()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect);
        await ClearAsync(run, "REPACK");

        var moving = (await OkAsync(Redeliver(run, "ORIGINAL")))[0];
        Assert.Equal("MOVING", moving.GetProperty("status").GetString());
        var job = moving.GetProperty("redeliveryJobId").GetGuid();
        Assert.NotEqual(run.JobId, job);
        Assert.Equal(("IN_PROGRESS", "QUEUED"), await StatusAsync(run));
        await RefusedAsync(Redeliver(run, "ORIGINAL"), "inspection_case_moving");

        await using (var scope = Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WorkflowExecutionDbContext>();
            var rows = await db.JobContainers.AsNoTracking().Where(c => c.ContainerId == run.ContainerId).ToListAsync();
            Assert.Equal(2, rows.Count);
            Assert.All(rows, r => Assert.Equal(run.RequestId, r.TransportRequestId));
            Assert.Single(rows, r => r.Status != JobContainerStatus.FAILED);
            // Postgres itself refuses a second live Job with the same container.
            (await db.JobContainers.SingleAsync(c => c.JobId == run.JobId && c.ContainerId == run.ContainerId)).Status = JobContainerStatus.ASSIGNED;
            await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        }

        await PublishAsync(new JobContainerStatusChanged(job, run.RequestId, run.ContainerId, "ONBOARD"));
        Assert.Equal(ContainerStatus.IN_TRANSIT, (await BoxAsync(run)).Status);
        await PublishAsync(new JobContainerStatusChanged(job, run.RequestId, run.ContainerId, "DELIVERED") { Loaded = true });

        Assert.Equal(("COMPLETED", "COMPLETED"), await StatusAsync(run));
        var closed = await CaseAsync(run);
        Assert.Equal(("CLOSED", "DELIVERED"), (closed.GetProperty("status").GetString(), closed.GetProperty("outcome").GetString()));
        var box = await BoxAsync(run);
        Assert.Equal((ContainerStatus.STORED, run.Seed.DestinationLocationId), (box.Status, box.CurrentStorageLocationId!.Value));
    }

    [Fact]
    public async Task A_trip_cancelled_before_loading_leaves_it_waiting_and_a_new_one_can_be_asked_for()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect);
        await ClearAsync(run, "REPACK");
        var first = (await OkAsync(Redeliver(run, "ORIGINAL")))[0].GetProperty("redeliveryJobId").GetGuid();
        await EndJobAsync(first, run.ContainerId, JobContainerStatus.CANCELLED);
        await PublishAsync(new JobContainerStatusChanged(first, run.RequestId, run.ContainerId, "CANCELLED"));

        Assert.Equal(("IN_PROGRESS", "INSPECTION_HOLD"), await StatusAsync(run));
        Assert.Equal("CLEARED", (await CaseAsync(run)).GetProperty("status").GetString());
        var second = (await OkAsync(Redeliver(run, "ORIGINAL")))[0].GetProperty("redeliveryJobId").GetGuid();
        Assert.NotEqual(first, second);
    }

    [Fact]
    public async Task Scrapped_goods_leave_the_stock_and_their_line_is_not_delivered()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.ContentsDamaged);
        // Filed by an Administrator (the test client is one): decided at once, out of the stock, line not delivered.
        var closed = await ClearAsync(run, "SCRAP");

        Assert.Equal(("CLOSED", "SCRAP"), (closed.GetProperty("status").GetString(), closed.GetProperty("outcome").GetString()));
        Assert.True(closed.GetProperty("approvalRequired").GetBoolean());
        Assert.Equal(("FAILED", "FAILED"), await StatusAsync(run));
        Assert.Equal(ContainerStatus.OUT_OF_SERVICE, (await BoxAsync(run)).Status);
    }

    [Fact]
    public async Task After_a_cancel_it_still_needs_its_report_and_the_request_ends_when_it_is_on_a_shelf()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect);
        var cancel = await Client.PostAsJsonAsync($"{Requests}/{run.RequestId}/cancel", new { reason = "customer cancelled" });
        Assert.True(cancel.IsSuccessStatusCode, await cancel.Content.ReadAsStringAsync());
        Assert.Equal(("CANCELLING", "INSPECTION_HOLD"), await StatusAsync(run));
        await RefusedAsync(HandCarry(run, run.Seed.SourceLocationId), "inspection_case_not_cleared");

        await ClearAsync(run, "REPACK");
        var closed = await OkAsync(HandCarry(run, run.Seed.SourceLocationId));

        Assert.Equal("RETURNED_TO_SHELF", closed.GetProperty("outcome").GetString());
        Assert.Equal(("CANCELLED", "CANCELLED"), await StatusAsync(run));
        Assert.Equal(run.Seed.SourceLocationId, (await BoxAsync(run)).CurrentStorageLocationId);
        var cancellation = await Client.GetFromJsonAsync<JsonElement>($"{Requests}/{run.RequestId}/cancellation");
        Assert.Equal("FINALIZED", cancellation.GetProperty("status").GetString());
    }

    [Fact]
    public async Task An_outbound_container_goes_back_to_a_shelf_not_shipped_or_on_to_its_gate()
    {
        var back = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect, outbound: true);
        await ClearAsync(back, "REPACK");
        var job = (await OkAsync(Redeliver(back, "SHELF", back.Seed.SourceLocationId)))[0].GetProperty("redeliveryJobId").GetGuid();
        await PublishAsync(new JobContainerStatusChanged(job, back.RequestId, back.ContainerId, "ONBOARD"));
        await PublishAsync(new JobContainerStatusChanged(job, back.RequestId, back.ContainerId, "DELIVERED") { Loaded = true });
        Assert.Equal("RETURNED_TO_SHELF", (await CaseAsync(back)).GetProperty("outcome").GetString());
        Assert.Equal(("FAILED", "FAILED"), await StatusAsync(back));
        Assert.Equal(back.Seed.SourceLocationId, (await BoxAsync(back)).CurrentStorageLocationId);

        var cancelled = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect, outbound: true);
        (await Client.PostAsJsonAsync($"{Requests}/{cancelled.RequestId}/cancel", new { reason = "customer cancelled" })).EnsureSuccessStatusCode();
        await ClearAsync(cancelled, "REPACK");
        await RefusedAsync(Redeliver(cancelled, "ORIGINAL"), "inspection_shelf_only_after_cancel");
    }

    [Fact]
    public async Task Goods_a_person_at_the_inspection_takes_out_of_the_stock_wait_for_an_administrator()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.ContentsDamaged);
        await PhotoAsync(run, "BEFORE");
        await PhotoAsync(run, "AFTER");
        var staff = await StaffAsync(run);

        var waiting = await OkAsync(Report(run, "SCRAP", client: staff));
        Assert.Equal("AWAITING_APPROVAL", waiting.GetProperty("status").GetString());
        Assert.Empty(Actions(waiting));
        var id = waiting.GetProperty("id").GetGuid();
        Assert.Equal(HttpStatusCode.Forbidden, (await staff.PostAsync($"{Cases}/{id}/approve", null)).StatusCode);

        var back = await OkAsync(Client.PostAsJsonAsync($"{Cases}/{id}/reject", new { reason = "half of it is fine" }));
        Assert.Equal(("AWAITING_REPORT", "half of it is fine"), (back.GetProperty("status").GetString(), back.GetProperty("rejectionReason").GetString()));
        Assert.Equal(("IN_PROGRESS", "INSPECTION_HOLD"), await StatusAsync(run));

        await OkAsync(Report(run, "SCRAP", client: staff));
        var closed = await OkAsync(Client.PostAsync($"{Cases}/{id}/approve", null));
        Assert.Equal(("CLOSED", "SCRAP"), (closed.GetProperty("status").GetString(), closed.GetProperty("outcome").GetString()));
        Assert.Equal(("FAILED", "FAILED"), await StatusAsync(run));
        Assert.Equal(ContainerStatus.OUT_OF_SERVICE, (await BoxAsync(run)).Status);
    }

    [Fact]
    public async Task A_container_that_fails_again_gets_a_new_case_and_a_repeated_event_changes_nothing()
    {
        var run = await FailedAtInspectionAsync(ContainerProblemCodes.PackagingDefect);
        await ClearAsync(run, "REPACK");
        var job = (await OkAsync(Redeliver(run, "ORIGINAL")))[0].GetProperty("redeliveryJobId").GetGuid();
        await EndJobAsync(job, run.ContainerId, JobContainerStatus.FAILED);
        var again = new JobContainerStatusChanged(job, run.RequestId, run.ContainerId, "FAILED")
        {
            Inspection = new InspectionFailure("JOB-AGAIN", Guid.NewGuid(), "CONFIRM_PICKUP", null, run.Seed.SourceEndpointId,
                [ContainerProblemCodes.ContainerDamaged], "torn again", null)
        };
        await PublishAsync(again);
        await PublishAsync(again);
        var issue = Guid.NewGuid();
        await PublishAsync(new InspectionIssueFiled(job, run.ContainerId, issue));

        var cases = (await Client.GetFromJsonAsync<JsonElement>($"{Cases}?status=ALL&transportRequestId={run.RequestId}")).GetProperty("items");
        Assert.Equal(2, cases.GetArrayLength());
        Assert.Single(cases.EnumerateArray(), c => c.GetProperty("outcome").GetString() == "FAILED_AGAIN");
        var open = Assert.Single(cases.EnumerateArray(), c => c.GetProperty("status").GetString() == "AWAITING_REPORT");
        Assert.Equal(issue, open.GetProperty("issueId").GetGuid());
        Assert.Equal(("IN_PROGRESS", "INSPECTION_HOLD"), await StatusAsync(run));
    }

    // ------------------------------------------------------------------ helpers

    /// <summary>A Staff member signed in for real, working in the warehouse of the run.</summary>
    private async Task<HttpClient> StaffAsync(Run run)
    {
        var name = "qi-" + Guid.NewGuid().ToString("N")[..8];
        await Factory.CreateAccountAsync(name, WaroTrans.Identity.Enums.AccountRole.STAFF);
        var session = await (await Client.PostAsJsonAsync("/api/identity/login", new { username = name, password = IdentityTestSupport.Password }))
            .Content.ReadFromJsonAsync<SessionDto>();
        var client = Factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", session!.AccessToken);
        return client;
    }

    private sealed record Run(TransportRequestScenario.Seed Seed, Guid RequestId, Guid JobId, Guid ContainerId, string Barcode);

    private async Task<Run> FailedAtInspectionAsync(string defect, bool outbound = false)
    {
        await using (var scope = Services.CreateAsyncScope())
        {
            await scope.ServiceProvider.GetRequiredService<StandardWorkflowSeeder>()
                .SeedAsync(StandardWorkflowFixtures.Definitions(), new WorkflowSeedOptions(Publish: true), CancellationToken.None);
        }

        var barcode = "QI-" + Guid.NewGuid().ToString("N")[..8];
        var seed = await TransportRequestScenario.SeedAsync(Services, Client, barcode);
        var requestId = await TransportRequestScenario.SubmitAsync(Client, seed, await TransportRequestScenario.CreatePublishedWorkflowAsync(Client));
        if (outbound)
        {
            // As an outbound line: bound for a gate, not a shelf.
            await using var scope = Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<TransportationDbContext>();
            (await db.TransportRequestDetails.SingleAsync(d => d.TransportRequestId == requestId)).DestinationStorageLocationId = null;
            await db.SaveChangesAsync();
        }

        var queued = await (await Client.PostAsync($"{Requests}/{requestId}/queue", null)).Content.ReadFromJsonAsync<JsonElement>();
        var job = queued.GetProperty("jobs")[0];
        var jobId = job.GetProperty("jobId").GetGuid();
        await PublishAsync(new JobContainerStatusChanged(jobId, requestId, seed.ContainerId, "ONBOARD"));
        await EndJobAsync(jobId, seed.ContainerId, JobContainerStatus.FAILED);
        await PublishAsync(new JobContainerStatusChanged(jobId, requestId, seed.ContainerId, "FAILED")
        {
            Loaded = true,
            Inspection = new InspectionFailure(
                job.GetProperty("jobNo").GetString()!, Guid.NewGuid(), "CONFIRM_INSPECTION", null, seed.SourceEndpointId, [defect], "torn box", null)
        });

        // The Job engine files the issue and the hold in the product; here the background tick of the cases does.
        for (var i = 0; i < 80; i++)
        {
            var run = new Run(seed, requestId, jobId, seed.ContainerId, barcode);
            if ((await CaseAsync(run)).GetProperty("issueId").ValueKind != JsonValueKind.Null && (await BoxAsync(run)).Status == ContainerStatus.HOLD) return run;
            await Task.Delay(500);
        }

        throw new TimeoutException("The issue of the inspection case was never made.");
    }

    private async Task EndJobAsync(Guid jobId, Guid containerId, JobContainerStatus status)
    {
        await using var scope = Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<WorkflowExecutionDbContext>();
        var job = await db.Jobs.Include(j => j.JobContainers).SingleAsync(j => j.Id == jobId);
        job.Status = status == JobContainerStatus.CANCELLED ? JobStatus.CANCELLED : JobStatus.COMPLETED;
        job.JobContainers.Single(c => c.ContainerId == containerId).Status = status;
        await db.SaveChangesAsync();
    }

    private async Task PublishAsync<TEvent>(TEvent change) where TEvent : IIntegrationEvent
    {
        await using var scope = Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<IIntegrationEventPublisher>().PublishAsync(change);
    }

    private async Task<JsonElement> CaseAsync(Run run) =>
        (await Client.GetFromJsonAsync<JsonElement>($"{Cases}?status=ALL&transportRequestId={run.RequestId}")).GetProperty("items")[0];

    private async Task<Container> BoxAsync(Run run)
    {
        await using var scope = Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<WarehouseDbContext>().Containers.AsNoTracking().SingleAsync(c => c.Id == run.ContainerId);
    }

    private async Task<(string Request, string Detail)> StatusAsync(Run run)
    {
        var request = await Client.GetFromJsonAsync<JsonElement>($"{Requests}/{run.RequestId}");
        return (request.GetProperty("status").GetString()!, request.GetProperty("details")[0].GetProperty("status").GetString()!);
    }

    private async Task PhotoAsync(Run run, string stage)
    {
        var issueId = (await CaseAsync(run)).GetProperty("issueId").GetGuid();
        var version = (await Client.GetFromJsonAsync<JsonElement>($"/api/operations/issues/{issueId}")).GetProperty("version").GetInt32();
        var body = new ByteArrayContent([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
        body.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        var response = await Client.PostAsync(
            $"/api/operations/issues/{issueId}/evidence/photos?photoId={Guid.NewGuid()}&expectedVersion={version}&stage={stage}", body);
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
    }

    private async Task<JsonElement> ClearAsync(Run run, string disposition)
    {
        await PhotoAsync(run, "BEFORE");
        await PhotoAsync(run, "AFTER");
        return await OkAsync(Report(run, disposition));
    }

    private Task<HttpResponseMessage> Report(Run run, string disposition, string? barcode = null, HttpClient? client = null) => PostAsync(run, "report", new
    {
        disposition, note = "looked at it and dealt with it", scannedBarcode = barcode ?? run.Barcode
    }, client);

    private Task<HttpResponseMessage> HandCarry(Run run, Guid shelf) => PostAsync(run, "hand-carry", new
    {
        storageLocationId = shelf, levelNo = 1, scannedBarcode = run.Barcode
    });

    private async Task<HttpResponseMessage> Redeliver(Run run, string destination, Guid? shelf = null) =>
        await Client.PostAsJsonAsync($"{Cases}/redeliver", new
        {
            caseIds = new[] { (await CaseAsync(run)).GetProperty("id").GetGuid() }, destination, storageLocationId = shelf, levelNo = shelf is null ? (int?)null : 1
        });

    private async Task<HttpResponseMessage> PostAsync(Run run, string action, object body, HttpClient? client = null) =>
        await (client ?? Client).PostAsJsonAsync($"{Cases}/{(await CaseAsync(run)).GetProperty("id").GetGuid()}/{action}", body);

    private static async Task<JsonElement> OkAsync(Task<HttpResponseMessage> call)
    {
        var response = await call;
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static async Task RefusedAsync(Task<HttpResponseMessage> call, string code)
    {
        var response = await call;
        Assert.Contains(response.StatusCode, new[] { HttpStatusCode.Conflict, HttpStatusCode.BadRequest });
        Assert.Equal(code, await response.ReadErrorCodeAsync());
    }

    private static string?[] Actions(JsonElement row) => row.GetProperty("actions").EnumerateArray().Select(a => a.GetString()).ToArray();
}

using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Transportation.Entities;

namespace WaroTrans.UnitTests.Transportation.Entities;

public sealed class InspectionCaseTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 20, 8, 0, 0, TimeSpan.Zero);
    private readonly Guid _staff = Guid.NewGuid();
    private readonly Guid _admin = Guid.NewGuid();

    private static InspectionCase Case(params string[] defects) =>
        InspectionCase.Open(
            new TransportRequestDetail { Id = Guid.NewGuid(), TransportRequestId = Guid.NewGuid(), ContainerId = Guid.NewGuid() },
            Guid.NewGuid(), Guid.NewGuid(), "JOB-1", Guid.NewGuid(), "CONFIRM", null, Guid.NewGuid(), defects, "wet", null, Now);

    [Theory]
    [InlineData(ContainerHoldOutcomes.Scrap, ContainerProblemCodes.ContentsDamaged)]
    [InlineData(ContainerHoldOutcomes.ReturnSupplier, ContainerProblemCodes.ProductMismatch)]
    public void Goods_that_leave_the_stock_wait_for_an_administrator(string disposition, string defect)
    {
        var row = Case(defect);
        row.Report(disposition, null, "spoiled", "B1", _staff, actorDecides: false, Now);
        Assert.Equal(InspectionCaseStatuses.AwaitingApproval, row.Status);
        Assert.Null(row.DecidedBy);
        Assert.Throws<ConflictException>(() => row.StartMoving(Guid.NewGuid(), Guid.NewGuid(), _staff, Now));

        row.Reject(_admin, "count again", Now);
        Assert.Equal((InspectionCaseStatuses.AwaitingReport, "count again"), (row.Status, row.RejectionReason));

        row.Report(disposition, null, "still spoiled", "B1", _staff, actorDecides: false, Now);
        Assert.Null(row.RejectionReason);
        row.Approve(_admin, Now);
        Assert.Equal((InspectionCaseStatuses.Cleared, _admin), (row.Status, row.DecidedBy));
        Assert.Throws<ConflictException>(() => row.Approve(_admin, Now));
    }

    [Fact]
    public void An_administrator_who_files_the_report_decides_at_once()
    {
        var row = Case(ContainerProblemCodes.ContentsDamaged);
        row.Report(ContainerHoldOutcomes.Scrap, null, "spoiled", "B1", _admin, actorDecides: true, Now);
        Assert.Equal((InspectionCaseStatuses.Cleared, _admin), (row.Status, row.DecidedBy));
    }

    [Fact]
    public void Goods_that_stay_in_the_stock_need_no_administrator()
    {
        var row = Case(ContainerProblemCodes.PackagingDefect);
        row.Report(ContainerHoldOutcomes.Repack, null, "new box", "B1", _staff, actorDecides: false, Now);
        Assert.Equal((InspectionCaseStatuses.Cleared, false), (row.Status, row.ApprovalRequired));

        row.StartMoving(Guid.NewGuid(), Guid.NewGuid(), _staff, Now);
        row.BackToCleared(Now);
        Assert.Equal((InspectionCaseStatuses.Cleared, null), (row.Status, row.TripId));
        row.Close(InspectionCaseOutcomes.Delivered, _staff, Now);
        row.Close(InspectionCaseOutcomes.TripEnded, null, Now);
        Assert.Equal(InspectionCaseOutcomes.Delivered, row.Outcome);
    }
}

using WaroTrans.Fleet.Features.IssueNavigateCommand;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Entities;
using WaroTrans.Navigation.Enums;

namespace WaroTrans.UnitTests.Fleet;

/// <summary>
/// 2026-12-14 (operator): the robot arrives on the heading drawn on the map for every endpoint type; a yaw tolerance
/// of PI (180 deg) means any heading.
/// </summary>
public sealed class EndpointHeadingTests
{
    private static EndpointPoseWithType Ep(EndpointType type, double? yawTolerance) =>
        new(Guid.NewGuid(), "EP-X", "X", type, true, 1, 2, 0.08, Math.PI / 2, yawTolerance);

    [Theory]
    [InlineData(EndpointType.WAYPOINT)]
    [InlineData(EndpointType.PARK)]
    [InlineData(EndpointType.CHARGER)]
    [InlineData(EndpointType.QUEUE)]
    public void Every_endpoint_type_with_a_5_degree_tolerance_requires_its_heading(EndpointType type)
    {
        Assert.True(IssueNavigateCommandHandler.EndpointHasHeading(Ep(type, 0.0873)));
        Assert.True(Endpoint.TypeHasHeading(type));
    }

    [Fact]
    public void A_180_degree_tolerance_means_any_heading() =>
        Assert.False(IssueNavigateCommandHandler.EndpointHasHeading(Ep(EndpointType.WAYPOINT, Math.PI)));

    [Fact]
    public void An_endpoint_read_without_a_tolerance_keeps_its_heading() =>
        Assert.True(IssueNavigateCommandHandler.EndpointHasHeading(Ep(EndpointType.WAYPOINT, null)));
}

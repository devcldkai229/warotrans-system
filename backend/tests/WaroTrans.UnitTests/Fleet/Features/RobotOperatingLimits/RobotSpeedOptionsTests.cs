using WaroTrans.Fleet.Features.RobotOperatingLimits;

namespace WaroTrans.UnitTests.Fleet.Features.RobotOperatingLimits;

/// <summary>Operator 2026-12-06: fleet ceiling 0.4 m/s; RBT-002 (8 V motors on a 12 V pack) at most 70 % = 0.30 m/s.</summary>
public sealed class RobotSpeedOptionsTests
{
    [Theory]
    [InlineData("RBT-001", 0.4)]
    [InlineData("RBT-002", 0.30)]
    [InlineData("rbt-002", 0.30)]
    [InlineData("RBT-009", 0.4)]
    public void Each_robot_has_its_ceiling_never_above_the_fleets(string code, double expected) =>
        Assert.Equal(expected, new RobotSpeedOptions().CeilingFor(code), 6);

    [Fact]
    public void A_configured_ceiling_above_the_fleets_is_cut_to_it()
    {
        var options = new RobotSpeedOptions { MaxMpsByRobot = new(StringComparer.OrdinalIgnoreCase) { ["RBT-001"] = 0.9 } };
        Assert.Equal(0.4, options.CeilingFor("RBT-001"), 6);
    }

    [Fact]
    public void A_stored_speed_above_a_lowered_ceiling_is_sent_at_the_ceiling()
    {
        var options = new RobotSpeedOptions();
        Assert.Equal(0.30, options.Effective("RBT-002", 0.35)!.Value, 6);
        Assert.Equal(0.25, options.Effective("RBT-002", 0.25)!.Value, 6);
        Assert.Equal(0.35, options.Effective("RBT-001", 0.35)!.Value, 6);
        Assert.Null(options.Effective("RBT-002", null));
    }
}

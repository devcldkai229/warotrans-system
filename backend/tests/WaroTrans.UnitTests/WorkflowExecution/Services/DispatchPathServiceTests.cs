using System.Text;
using Microsoft.Extensions.Options;
using WaroTrans.Fleet.Traffic;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.UnitTests.WorkflowExecution.Services;

/// <summary>
/// The dispatch distance is the way a robot really drives: around walls and keep-out zones, never against a one-way lane.
/// The test floor is 4 × 3 m: a lower corridor one way to the right (y 0-1), an upper corridor one way to the left
/// (y 2-3), a wall between them except at both ends.
/// </summary>
public sealed class DispatchPathServiceTests : IDisposable
{
    private const int W = 40;
    private const int H = 30;
    private const double Res = 0.1;
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "dispatch-path-" + Guid.NewGuid().ToString("N"));

    public DispatchPathServiceTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    /// <summary>Writes the bundle; <paramref name="blocked"/> marks keep-out cells (x, y in metres).</summary>
    private string Bundle(Guid mapVersionId, Func<double, double, bool>? blocked = null, bool lanes = true)
    {
        WritePgm("map.pgm", (x, y) => y is >= 1.0 and < 2.0 && x is >= 0.6 and < 3.4);
        if (blocked is not null) WritePgm("keepout_planning.pgm", blocked);
        File.WriteAllText(Path.Combine(_dir, "map.yaml"),
            "image: map.pgm\nresolution: 0.1\norigin:\n- 0.0\n- 0.0\n- 0.0\nnegate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.25\n");
        File.WriteAllText(Path.Combine(_dir, "semantic_manifest.json"), $"{{\"mapVersionId\": \"{mapVersionId}\"}}");
        if (lanes)
        {
            File.WriteAllText(Path.Combine(_dir, "lanes.json"), """
                {"lanes": [
                  {"code": "LOWER", "direction": "ONE_WAY", "width_meters": 1.0,
                   "tangent_samples": [{"a": [0.0, 0.5], "b": [4.0, 0.5], "tangent": 0.0}]},
                  {"code": "UPPER", "direction": "ONE_WAY", "width_meters": 1.0,
                   "tangent_samples": [{"a": [4.0, 2.5], "b": [0.0, 2.5], "tangent": 3.141592653589793}]}
                ]}
                """);
        }

        return _dir;
    }

    private void WritePgm(string name, Func<double, double, bool> occupied)
    {
        var header = Encoding.ASCII.GetBytes($"P5\n{W} {H}\n255\n");
        var pixels = new byte[W * H];
        for (var row = 0; row < H; row++)
        {
            for (var col = 0; col < W; col++)
            {
                var (x, y) = ((col + 0.5) * Res, (H - 1 - row + 0.5) * Res); // first PGM row = top of the map
                pixels[row * W + col] = occupied(x, y) ? (byte)0 : (byte)254;
            }
        }

        File.WriteAllBytes(Path.Combine(_dir, name), [.. header, .. pixels]);
    }

    private static DispatchPathService Service(string dir) =>
        new(Options.Create(new TrafficOptions { SemanticMapDirectory = dir }));

    [Fact]
    public void Along_a_one_way_lane_the_way_is_short_and_against_it_the_robot_goes_round()
    {
        var map = Guid.NewGuid();
        var robots = new[] { (Guid.NewGuid(), 1.0, 0.5), (Guid.NewGuid(), 3.0, 0.5) };

        // Pickup at the right end of the lower corridor: from the left it is along the lane.
        var right = Service(Bundle(map)).Measure(map, 3.0, 0.5, [robots[0]])!;
        Assert.InRange(right[robots[0].Item1]!.Value, 1.9, 2.4);

        // Pickup at the left end: from the right it is against the lane, round through the upper corridor.
        var left = Service(_dir).Measure(map, 1.0, 0.5, [robots[1]])!;
        Assert.True(left[robots[1].Item1] > 6.0, $"expected a detour, got {left[robots[1].Item1]}");
    }

    [Fact]
    public void No_way_through_walls_and_keep_out_zones_is_reported_as_none()
    {
        var map = Guid.NewGuid();
        var robot = (Guid.NewGuid(), 3.0, 0.5);
        // A keep-out band across the whole floor at x 1.8-2.2.
        var measured = Service(Bundle(map, blocked: (x, _) => x is >= 1.8 and < 2.2)).Measure(map, 1.0, 0.5, [robot])!;

        Assert.True(measured.ContainsKey(robot.Item1));
        Assert.Null(measured[robot.Item1]);
    }

    [Fact]
    public void A_bundle_of_another_map_measures_nothing()
    {
        Bundle(Guid.NewGuid());
        Assert.Null(Service(_dir).Measure(Guid.NewGuid(), 1.0, 0.5, [(Guid.NewGuid(), 3.0, 0.5)]));
        Assert.Null(new DispatchPathService().Measure(Guid.NewGuid(), 1.0, 0.5, []));
    }

    [Fact]
    public void Both_forms_of_the_yaml_origin_are_read()
    {
        Assert.Equal((0.990905, -1.506084), DispatchPathService.ReadOrigin("origin:\n- 0.990905\n- -1.506084\n- 0.0\n"));
        Assert.Equal((-1.642, -1.966), DispatchPathService.ReadOrigin("origin: [-1.642, -1.966, 0]\n"));
    }
}

using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Maps;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.WorkflowExecution.Services;

/// <summary>
/// Dispatch distance: how far each robot really drives to the pickup, on the map bundle of the Job's map
/// (Traffic:SemanticMapDirectory) — walls and the planning keep-out mask, inflated like Nav2, and no step against a
/// one-way lane (lanes.json), as the robots' lane-aware planner. Null when there is no bundle for that map: dispatch then
/// uses the straight line times a detour factor.
/// </summary>
public sealed class DispatchPathService(IOptions<TrafficOptions>? traffic = null)
{
    /// <summary>A step more than this far from a lane's direction (cos 120°) goes against it.</summary>
    private const double AgainstLaneCos = -0.5;

    /// <summary>Around the robot and the pickup, inflated (not lethal) cells may be crossed: parked at a wall, docked at a shelf.</summary>
    public const double EscapeMeters = 0.35;

    private static readonly ConcurrentDictionary<string, RouteGrid?> Grids = new(StringComparer.Ordinal);

    /// <summary>The bundle's cost grid with its one-way lane directions; built once per directory.</summary>
    public sealed record RouteGrid(RouteCostEvaluator.CostGrid Cost, double[]?[] LaneTangents)
    {
        /// <summary>A step into a one-way lane cell is allowed when it goes along (or across) at least one lane there.</summary>
        public bool StepAllowed(int c, int r, int nc, int nr)
        {
            var tangents = LaneTangents[nr * Cost.Width + nc];
            if (tangents is null) return true;
            var (dx, dy) = (nc - c, nr - r);
            var len = Math.Sqrt(dx * dx + dy * dy);
            foreach (var t in tangents)
            {
                if ((dx * Math.Cos(t) + dy * Math.Sin(t)) / len >= AgainstLaneCos) return true;
            }

            return false;
        }

        /// <summary>
        /// Path lengths already measured, by start and goal on a <see cref="CacheStepMeters"/> grid: the map is fixed, so
        /// the same robot place and pickup give the same way. Dispatch measured every robot to every queued pickup each
        /// 2 s tick, up to 1.7 s per tick (sim 2026-12-01), while the deadlock breaker waited for the same engine gate.
        /// </summary>
        private readonly ConcurrentDictionary<(int, int, int, int), double?> _paths = new();

        private const double CacheStepMeters = 0.05;
        private const int CacheMaxEntries = 50_000;

        /// <summary>Length (m) of the way from (sx, sy) to (gx, gy); null when there is none.</summary>
        public double? PathMeters(double sx, double sy, double gx, double gy)
        {
            var key = ((int)Math.Round(sx / CacheStepMeters), (int)Math.Round(sy / CacheStepMeters),
                (int)Math.Round(gx / CacheStepMeters), (int)Math.Round(gy / CacheStepMeters));
            if (_paths.TryGetValue(key, out var known)) return known;
            if (_paths.Count > CacheMaxEntries) _paths.Clear();
            var meters = Measure(sx, sy, gx, gy);
            _paths[key] = meters;
            return meters;
        }

        private double? Measure(double sx, double sy, double gx, double gy)
        {
            var route = RouteCostEvaluator.Plan(Cost, sx, sy, gx, gy, StepAllowed, EscapeMeters);
            if (route.Found) return route.LengthMeters;

            // A robot left standing the wrong way in a lane (pushed by hand) still has a way out: Nav2 turns it around.
            // Without the lane rule there is no way at all only when walls or keep-out zones close it.
            route = RouteCostEvaluator.Plan(Cost, sx, sy, gx, gy, null, EscapeMeters);
            return route.Found ? route.LengthMeters : null;
        }
    }

    /// <summary>The bundle directory serving this map version, or null.</summary>
    public string? BundleFor(Guid mapVersionId)
    {
        var dir = traffic?.Value.SemanticMapDirectory?.Trim();
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return null;
        return ManifestMapVersionId(dir) == mapVersionId ? dir : null;
    }

    /// <summary>The manifest's map version, read again only when the file changed (it was parsed on every dispatch call).</summary>
    private static Guid? ManifestMapVersionId(string dir)
    {
        var path = Path.Combine(dir, "semantic_manifest.json");
        var stamp = File.Exists(path) ? File.GetLastWriteTimeUtc(path) : DateTime.MinValue;
        if (Manifests.TryGetValue(dir, out var known) && known.Stamp == stamp) return known.Id;
        var id = SemanticReservation.TryReadManifestMapVersionId(dir);
        Manifests[dir] = (stamp, id);
        return id;
    }

    private static readonly ConcurrentDictionary<string, (DateTime Stamp, Guid? Id)> Manifests = new(StringComparer.Ordinal);

    /// <summary>
    /// The way on the map from each robot to the pickup (null value: no way). Null: no bundle for this map, nothing measured.
    /// </summary>
    public IReadOnlyDictionary<Guid, double?>? Measure(
        Guid mapVersionId, double goalX, double goalY, IEnumerable<(Guid RobotId, double X, double Y)> robots)
    {
        if (BundleFor(mapVersionId) is not { } dir || GridFor(dir) is not { } grid) return null;
        var result = new Dictionary<Guid, double?>();
        foreach (var (id, x, y) in robots)
        {
            result[id] = grid.PathMeters(x, y, goalX, goalY) is { } meters ? Math.Round(meters, 2) : null;
        }

        return result;
    }

    public static RouteGrid? GridFor(string bundleDirectory) => Grids.GetOrAdd(bundleDirectory, Build);

    private static RouteGrid? Build(string dir)
    {
        try
        {
            var yaml = File.ReadAllText(Path.Combine(dir, "map.yaml"));
            var res = double.Parse(System.Text.RegularExpressions.Regex.Match(yaml, @"resolution:\s*([\d.]+)").Groups[1].Value,
                System.Globalization.CultureInfo.InvariantCulture);
            var origin = ReadOrigin(yaml);
            if (StaticCostmap.ReadPgm(File.ReadAllBytes(Path.Combine(dir, "map.pgm"))) is not { } pgm) return null;

            // Walls, plus the planning keep-out mask when the bundle has one (same size and origin as the map).
            var (occupied, _) = StaticCostmap.Classify(pgm.Pixels);
            var keepoutPath = Path.Combine(dir, "keepout_planning.pgm");
            if (File.Exists(keepoutPath) && StaticCostmap.ReadPgm(File.ReadAllBytes(keepoutPath)) is { } keepout
                && keepout.Width == pgm.Width && keepout.Height == pgm.Height)
            {
                var (blocked, _) = StaticCostmap.Classify(keepout.Pixels);
                for (var i = 0; i < occupied.Length; i++) occupied[i] |= blocked[i];
            }

            var cost = StaticCostmap.Compute(occupied, pgm.Width, pgm.Height, res,
                StaticCostmap.DefaultInscribed, 0.35, 4.0);
            var grid = new RouteCostEvaluator.CostGrid(pgm.Width, pgm.Height, res, origin.X, origin.Y, cost);
            return new RouteGrid(grid, LaneTangents(grid, Path.Combine(dir, "lanes.json")));
        }
        catch (Exception ex) when (ex is IOException or FormatException or IndexOutOfRangeException or JsonException)
        {
            return null;
        }
    }

    /// <summary>"origin: [x, y, yaw]" or the block form "origin:\n- x\n- y\n- yaw".</summary>
    public static (double X, double Y) ReadOrigin(string yaml)
    {
        var inline = System.Text.RegularExpressions.Regex.Match(yaml, @"origin:\s*\[([^\]]+)\]");
        var values = inline.Success
            ? inline.Groups[1].Value.Split(',')
            : System.Text.RegularExpressions.Regex.Match(yaml, @"origin:\s*\n\s*-\s*([-\d.eE]+)\s*\n\s*-\s*([-\d.eE]+)")
                .Groups.Values.Skip(1).Select(g => g.Value).ToArray();
        return (double.Parse(values[0].Trim(), System.Globalization.CultureInfo.InvariantCulture),
            double.Parse(values[1].Trim(), System.Globalization.CultureInfo.InvariantCulture));
    }

    /// <summary>Per cell (rows bottom-up), the directions (rad) of the one-way lanes covering it; null when none.</summary>
    private static double[]?[] LaneTangents(RouteCostEvaluator.CostGrid grid, string lanesPath)
    {
        var tangents = new double[]?[grid.Width * grid.Height];
        if (!File.Exists(lanesPath)) return tangents;
        using var doc = JsonDocument.Parse(File.ReadAllText(lanesPath));
        if (!doc.RootElement.TryGetProperty("lanes", out var lanes) || lanes.ValueKind != JsonValueKind.Array) return tangents;

        var cells = new List<double>[grid.Width * grid.Height];
        foreach (var lane in lanes.EnumerateArray())
        {
            if (!lane.TryGetProperty("direction", out var direction) || direction.GetString() != "ONE_WAY") continue;
            var half = (lane.TryGetProperty("width_meters", out var w) && w.ValueKind == JsonValueKind.Number ? w.GetDouble() : 0.6) / 2;
            if (!lane.TryGetProperty("tangent_samples", out var samples) || samples.ValueKind != JsonValueKind.Array) continue;
            foreach (var sample in samples.EnumerateArray())
            {
                var a = sample.GetProperty("a");
                var b = sample.GetProperty("b");
                var (ax, ay, bx, by) = (a[0].GetDouble(), a[1].GetDouble(), b[0].GetDouble(), b[1].GetDouble());
                var tangent = sample.GetProperty("tangent").GetDouble();
                var (c0, r0) = grid.Cell(Math.Min(ax, bx) - half, Math.Min(ay, by) - half);
                var (c1, r1) = grid.Cell(Math.Max(ax, bx) + half, Math.Max(ay, by) + half);
                for (var r = Math.Max(0, r0); r <= Math.Min(grid.Height - 1, r1); r++)
                {
                    for (var c = Math.Max(0, c0); c <= Math.Min(grid.Width - 1, c1); c++)
                    {
                        var (px, py) = grid.Center(c, r);
                        if (SegmentDistance(px, py, ax, ay, bx, by) > half) continue;
                        (cells[r * grid.Width + c] ??= []).Add(tangent);
                    }
                }
            }
        }

        for (var i = 0; i < cells.Length; i++) tangents[i] = cells[i]?.ToArray();
        return tangents;
    }

    private static double SegmentDistance(double px, double py, double ax, double ay, double bx, double by)
    {
        var (dx, dy) = (bx - ax, by - ay);
        var len2 = dx * dx + dy * dy;
        var t = len2 <= 1e-12 ? 0 : Math.Clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
        return Math.Sqrt(Math.Pow(px - (ax + t * dx), 2) + Math.Pow(py - (ay + t * dy), 2));
    }
}

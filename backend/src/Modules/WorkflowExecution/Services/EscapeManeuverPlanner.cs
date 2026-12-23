namespace WaroTrans.WorkflowExecution.Services;

/// <summary>A robot body for the escape planner: centre pose, half sizes and the body centre's offset along the heading.</summary>
public sealed record EscapeBody(double X, double Y, double Yaw, double HalfLength, double HalfWidth, double CenterOffset = 0);

/// <summary>
/// One way out: back straight off <see cref="BackMeters"/>, turn in place <see cref="TurnRadians"/> (+ = left), then back
/// on <see cref="ThenBackMeters"/> at the new heading (a sideways shift: the tail swings to the side opposite the turn).
/// </summary>
public sealed record EscapeManeuver(double BackMeters, double TurnRadians, double Score, double PathClearanceMeters,
    double SeparationMeters, string Why, double ThenBackMeters = 0, double FinalX = 0, double FinalY = 0, double FinalYaw = 0)
{
    public string Side => Math.Abs(TurnRadians) < 1e-3 ? "straight" : TurnRadians > 0 ? "left" : "right";
}

/// <summary>
/// Two robots standing too close to pass (lab 2026-11-29/30: they met nose to nose, one backed straight off and always
/// turned left, often towards the wall or back into the other robot's way). Instead every way out the robot can do
/// (STEP_BACK: back 0.15-0.45 m, then turn in place up to 1.2 rad left or right) is tried on the map: the body may never
/// touch a wall or a keep-out cell, never come within <see cref="BodyGapMeters"/> of the other robot, and never enter a
/// zone the other robot holds (traffic would refuse it). Of those that are left, the best one ends farthest off the way
/// the other robot is about to drive, with room around it, for the least motion. Pure: no I/O, unit tested.
/// </summary>
public static class EscapeManeuverPlanner
{
    public static readonly double[] BackOptions = [0.15, 0.25, 0.35, 0.50];

    public static readonly double[] TurnOptions = [0.0, 0.4, -0.4, 0.8, -0.8, 1.2, -1.2];

    /// <summary>Backing on after the turn: what moves the body sideways off the other robot's way.</summary>
    public static readonly double[] ThenBackOptions = [0.0, 0.2, 0.3, 0.4];

    /// <summary>The bodies never come closer than this while escaping.</summary>
    public const double BodyGapMeters = 0.04;

    /// <summary>Off the other robot's way by this much (beyond its half width) counts as fully clear.</summary>
    public const double ClearPathMeters = 0.45;

    /// <summary>Cost (Nav2 0-100 scale) at or above which a point of the body's outline is on a wall (lethal, unknown).</summary>
    public const byte WallCost = 100;

    /// <summary>
    /// The best way out for <paramref name="me"/>, or null when none is safe.
    /// <paramref name="blocked"/>: a point that may not be under the body (keep-out); <paramref name="poseAllowed"/>:
    /// a pose whose body may not stand there (it touches a zone the other robot holds); <paramref name="otherPath"/>: the
    /// way the other robot is about to drive (its proposed plan), from where it stands; <paramref name="endAllowed"/>: where
    /// it may end (out of the zone the other robot waits for).
    /// </summary>
    public static EscapeManeuver? Best(
        RouteCostEvaluator.CostGrid? grid,
        EscapeBody me,
        EscapeBody other,
        IReadOnlyList<(double X, double Y)> otherPath,
        Func<double, double, bool>? blocked = null,
        Func<double, double, double, bool>? poseAllowed = null,
        double maxBack = 0.50,
        double maxTurn = 1.2,
        double maxThenBack = 0.40,
        Func<double, double, double, bool>? endAllowed = null)
    {
        EscapeManeuver? best = null;
        var startGap = BodyGap(me, other);
        foreach (var back in BackOptions.Where(b => b <= maxBack + 1e-9))
        {
            foreach (var turn in TurnOptions.Where(t => Math.Abs(t) <= maxTurn + 1e-9))
            {
                foreach (var then in ThenBackOptions.Where(t => t <= maxThenBack + 1e-9 && (t == 0 || Math.Abs(turn) > 1e-3)))
                {
                    if (Evaluate(grid, me, other, otherPath, back, turn, startGap, blocked, poseAllowed, then) is { } m
                        && (endAllowed is null || endAllowed(m.FinalX, m.FinalY, m.FinalYaw))
                        && (best is null || m.Score > best.Score + 1e-9))
                    {
                        best = m;
                    }
                }
            }
        }

        return best;
    }

    /// <summary>Scores one way out; null when it is not safe.</summary>
    public static EscapeManeuver? Evaluate(
        RouteCostEvaluator.CostGrid? grid,
        EscapeBody me,
        EscapeBody other,
        IReadOnlyList<(double X, double Y)> otherPath,
        double back,
        double turn,
        double? startGap = null,
        Func<double, double, bool>? blocked = null,
        Func<double, double, double, bool>? poseAllowed = null,
        double thenBack = 0)
    {
        var gap0 = startGap ?? BodyGap(me, other);
        // Backing straight off: every 0.05 m. Then the turn in place: every 0.1 rad.
        var poses = new List<(double X, double Y, double Yaw)>();
        var n = Math.Max(1, (int)Math.Ceiling(back / 0.05));
        for (var i = 1; i <= n; i++)
        {
            var d = back * i / n;
            poses.Add((me.X - d * Math.Cos(me.Yaw), me.Y - d * Math.Sin(me.Yaw), me.Yaw));
        }

        var end = poses[^1];
        var k = (int)Math.Ceiling(Math.Abs(turn) / 0.1);
        for (var i = 1; i <= k; i++)
        {
            poses.Add((end.X, end.Y, me.Yaw + turn * i / k));
        }

        if (thenBack > 1e-9)
        {
            var yaw = me.Yaw + turn;
            var m = Math.Max(1, (int)Math.Ceiling(thenBack / 0.05));
            for (var i = 1; i <= m; i++)
            {
                var d = thenBack * i / m;
                poses.Add((end.X - d * Math.Cos(yaw), end.Y - d * Math.Sin(yaw), yaw));
            }
        }

        var final = poses[^1];
        double wallCost = 0;
        var points = 0;
        foreach (var p in poses)
        {
            var body = me with { X = p.X, Y = p.Y, Yaw = p.Yaw };
            // The gap may shrink a little while turning (a corner swings), never below the floor.
            var gap = BodyGap(body, other);
            if (gap < Math.Min(BodyGapMeters, gap0 - 0.005))
            {
                return null;
            }

            if (poseAllowed is not null && !poseAllowed(p.X, p.Y, p.Yaw))
            {
                return null;
            }

            foreach (var (px, py) in Outline(body, 0.04))
            {
                if (blocked is not null && blocked(px, py))
                {
                    return null;
                }

                if (grid is null)
                {
                    continue;
                }

                var (c, r) = grid.Cell(px, py);
                if (!grid.Inside(c, r))
                {
                    return null;
                }

                // A point of the outline on a wall (lethal) or off the map (unknown 255) is a collision.
                var cost = grid.At(c, r);
                if (cost >= WallCost)
                {
                    return null;
                }

                if (p == final)
                {
                    wallCost += cost;
                    points++;
                }
            }
        }

        // Where it ends it must still be able to turn in place: its next NAVIGATE starts with a turn towards its path.
        // Lab V030 2026-12-02 H1: RBT-001 backed 0.35, turned +0.4 and backed on 0.30 m with its tail 5 cm off the east
        // wall ("room=0.67", no outline point on the wall); Nav2 then refused every turn (OBSTACLE_IN_FOOTPRINT, failed
        // to make progress) and the Job paused. A circle around the turning centre (the body's reach + a margin) and
        // a ring half way in may touch no wall and no keep-out cell.
        if (!CanTurnAt(grid, me, final.X, final.Y, blocked))
        {
            return null;
        }

        var finalBody = me with { X = final.X, Y = final.Y, Yaw = final.Yaw };
        var separation = BodyGap(finalBody, other);
        var pathClear = PathClearance(finalBody, other, otherPath);
        var room = points == 0 ? 1.0 : 1.0 - wallCost / points / 100.0;
        // Off the other robot's way matters most; then the gap between the bodies, room around the body; less motion is better.
        var score = 3.0 * Math.Min(pathClear, ClearPathMeters) / ClearPathMeters
                    + 1.0 * Math.Min(separation - gap0, 0.4) / 0.4
                    + 0.6 * room
                    - 0.4 * (back + thenBack)
                    - 0.15 * Math.Abs(turn);
        var why = FormattableString.Invariant(
            $"back={back:F2}:turn={turn:+0.0;-0.0;0.0}:then={thenBack:F2}:pathClear={pathClear:F2}:gap={separation:F2}:room={room:F2}");
        return new EscapeManeuver(back, turn, score, pathClear, separation, why, thenBack, final.X, final.Y, final.Yaw);
    }

    /// <summary>
    /// How far the body ends from the way the other robot is about to drive (the part of its path ahead of it, swept by
    /// its half width). No path known: the straight line ahead of the other robot (1 m), where it drives next.
    /// </summary>
    public static double PathClearance(EscapeBody body, EscapeBody other, IReadOnlyList<(double X, double Y)> otherPath)
    {
        var path = otherPath.Count >= 2
            ? otherPath
            : [(other.X, other.Y), (other.X + Math.Cos(other.Yaw), other.Y + Math.Sin(other.Yaw))];
        var best = double.MaxValue;
        var outline = Outline(body, 0.04).ToList();
        for (var i = 0; i + 1 < path.Count; i++)
        {
            var (ax, ay) = path[i];
            var (bx, by) = path[i + 1];
            foreach (var (px, py) in outline)
            {
                best = Math.Min(best, SegmentDistance(px, py, ax, ay, bx, by));
            }

            // Only the first ~1.5 m of its way counts: the rest is far ahead and changes with every plan.
            if (Math.Sqrt(Math.Pow(bx - path[0].X, 2) + Math.Pow(by - path[0].Y, 2)) > 1.5)
            {
                break;
            }
        }

        return Math.Max(0, best - other.HalfWidth);
    }

    /// <summary>Clearance beyond the body's reach that a turn in place needs (costmap padding, localization).</summary>
    public const double TurnRoomMarginMeters = 0.05;

    /// <summary>
    /// Whether a robot standing at (x, y) can turn in place: no wall (lethal or unknown) and no keep-out cell within
    /// the body's reach from the turning centre plus <see cref="TurnRoomMarginMeters"/>.
    /// </summary>
    public static bool CanTurnAt(RouteCostEvaluator.CostGrid? grid, EscapeBody me, double x, double y,
        Func<double, double, bool>? blocked = null)
    {
        var reach = Math.Sqrt(Math.Pow(me.HalfLength + Math.Abs(me.CenterOffset), 2) + me.HalfWidth * me.HalfWidth)
                    + TurnRoomMarginMeters;
        foreach (var r in new[] { reach, reach * 0.5 })
        {
            for (var i = 0; i < 32; i++)
            {
                var a = 2 * Math.PI * i / 32;
                var (px, py) = (x + r * Math.Cos(a), y + r * Math.Sin(a));
                if (blocked is not null && blocked(px, py))
                {
                    return false;
                }

                if (grid is null)
                {
                    continue;
                }

                var (c, row) = grid.Cell(px, py);
                if (!grid.Inside(c, row) || grid.At(c, row) >= WallCost)
                {
                    return false;
                }
            }
        }

        return true;
    }

    /// <summary>The smallest distance between two body rectangles (0 when they touch or overlap).</summary>
    public static double BodyGap(EscapeBody a, EscapeBody b)
    {
        var pa = Corners(a);
        var pb = Corners(b);
        if (Overlaps(pa, pb))
        {
            return 0;
        }

        var best = double.MaxValue;
        for (var i = 0; i < 4; i++)
        {
            for (var j = 0; j < 4; j++)
            {
                best = Math.Min(best, SegmentDistance(pa[i].X, pa[i].Y, pb[j].X, pb[j].Y, pb[(j + 1) % 4].X, pb[(j + 1) % 4].Y));
                best = Math.Min(best, SegmentDistance(pb[j].X, pb[j].Y, pa[i].X, pa[i].Y, pa[(i + 1) % 4].X, pa[(i + 1) % 4].Y));
            }
        }

        return best;
    }

    public static (double X, double Y)[] Corners(EscapeBody b)
    {
        var c = Math.Cos(b.Yaw);
        var s = Math.Sin(b.Yaw);
        var cx = b.X + b.CenterOffset * c;
        var cy = b.Y + b.CenterOffset * s;
        (double, double) At(double lx, double ly) => (cx + c * lx - s * ly, cy + s * lx + c * ly);
        return [At(b.HalfLength, b.HalfWidth), At(-b.HalfLength, b.HalfWidth), At(-b.HalfLength, -b.HalfWidth), At(b.HalfLength, -b.HalfWidth)];
    }

    /// <summary>Points on the body's outline every <paramref name="step"/> m, plus its centre.</summary>
    public static IEnumerable<(double X, double Y)> Outline(EscapeBody b, double step)
    {
        var corners = Corners(b);
        for (var i = 0; i < 4; i++)
        {
            var (ax, ay) = corners[i];
            var (bx, by) = corners[(i + 1) % 4];
            var len = Math.Sqrt(Math.Pow(bx - ax, 2) + Math.Pow(by - ay, 2));
            var n = Math.Max(1, (int)Math.Ceiling(len / step));
            for (var j = 0; j < n; j++)
            {
                yield return (ax + (bx - ax) * j / n, ay + (by - ay) * j / n);
            }
        }

        yield return (b.X + b.CenterOffset * Math.Cos(b.Yaw), b.Y + b.CenterOffset * Math.Sin(b.Yaw));
    }

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, Func<double, double, bool>?> Keepouts =
        new(StringComparer.Ordinal);

    /// <summary>
    /// The bundle's keep-out mask (keepout.pgm / keepout.yaml, the cells no robot body may enter) as a point test; null
    /// when the bundle has none. Cached per directory.
    /// </summary>
    public static Func<double, double, bool>? KeepoutOf(string? bundleDirectory)
    {
        if (string.IsNullOrWhiteSpace(bundleDirectory))
        {
            return null;
        }

        return Keepouts.GetOrAdd(bundleDirectory.Trim(), dir =>
        {
            try
            {
                var yamlPath = Path.Combine(dir, "keepout.yaml");
                var pgmPath = Path.Combine(dir, "keepout.pgm");
                if (!File.Exists(yamlPath) || !File.Exists(pgmPath))
                {
                    return null;
                }

                var yaml = File.ReadAllText(yamlPath);
                var inv = System.Globalization.CultureInfo.InvariantCulture;
                var res = double.Parse(System.Text.RegularExpressions.Regex.Match(yaml, @"resolution:\s*([\d.]+)").Groups[1].Value, inv);
                // origin: [x, y, yaw] or a YAML list on the next lines.
                var after = yaml[(yaml.IndexOf("origin:", StringComparison.Ordinal) + "origin:".Length)..];
                var numbers = System.Text.RegularExpressions.Regex.Matches(after, @"-?\d+(?:\.\d+)?(?:[eE]-?\d+)?")
                    .Take(2).Select(m => double.Parse(m.Value, inv)).ToArray();
                if (numbers.Length < 2 || WaroTrans.BuildingBlocks.Maps.StaticCostmap.ReadPgm(File.ReadAllBytes(pgmPath)) is not { } pgm)
                {
                    return null;
                }

                var (occupied, _) = WaroTrans.BuildingBlocks.Maps.StaticCostmap.Classify(pgm.Pixels);
                var (ox, oy, w, h) = (numbers[0], numbers[1], pgm.Width, pgm.Height);
                return (x, y) =>
                {
                    var c = (int)Math.Floor((x - ox) / res);
                    var rowFromBottom = (int)Math.Floor((y - oy) / res);
                    if (c < 0 || rowFromBottom < 0 || c >= w || rowFromBottom >= h)
                    {
                        return false;
                    }

                    return occupied[(h - 1 - rowFromBottom) * w + c]; // PGM rows are top-down
                };
            }
            catch (Exception ex) when (ex is IOException or FormatException or IndexOutOfRangeException or ArgumentException)
            {
                return null;
            }
        });
    }

    private static bool Overlaps((double X, double Y)[] a, (double X, double Y)[] b)
    {
        // Separating axis test on the four edge normals.
        foreach (var poly in new[] { a, b })
        {
            for (var i = 0; i < 4; i++)
            {
                var (x1, y1) = poly[i];
                var (x2, y2) = poly[(i + 1) % 4];
                var nx = y2 - y1;
                var ny = x1 - x2;
                double minA = double.MaxValue, maxA = double.MinValue, minB = double.MaxValue, maxB = double.MinValue;
                foreach (var (x, y) in a)
                {
                    var p = nx * x + ny * y;
                    minA = Math.Min(minA, p);
                    maxA = Math.Max(maxA, p);
                }

                foreach (var (x, y) in b)
                {
                    var p = nx * x + ny * y;
                    minB = Math.Min(minB, p);
                    maxB = Math.Max(maxB, p);
                }

                if (maxA < minB || maxB < minA)
                {
                    return false;
                }
            }
        }

        return true;
    }

    private static double SegmentDistance(double px, double py, double ax, double ay, double bx, double by)
    {
        var vx = bx - ax;
        var vy = by - ay;
        var len = vx * vx + vy * vy;
        var t = len <= 0 ? 0 : Math.Clamp(((px - ax) * vx + (py - ay) * vy) / len, 0, 1);
        return Math.Sqrt(Math.Pow(px - (ax + t * vx), 2) + Math.Pow(py - (ay + t * vy), 2));
    }
}

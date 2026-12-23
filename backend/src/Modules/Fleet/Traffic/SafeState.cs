using System.Collections.Immutable;

namespace WaroTrans.Fleet.Traffic;

/// <summary>
/// "Zones" model: would giving a robot this zone make a lock certain?
/// <para>
/// Zones are given one after the other, and the only test was "does somebody who waits for me hold it right now". Two
/// robots driving towards each other could then each take one of two neighbouring zones, and only afterwards did each ask
/// for the zone the other stood in (prod 2026-12-23 12:58 and 13:00: RBT-001 took EAST-N on its way to the charger, RBT-002
/// took QUEUE-B on its way out; neither could go on, and they stood nose to nose until somebody drove one by hand).
/// </para>
/// <para>
/// Both ways are known, so this is looked at before the zone is given: with the other robot where its own grant ends, is
/// there still an order in which one of the two gets to the end of its way? If there was one before the grant and there is
/// none after it, the robot waits where it is and the other one goes first. A robot refused here always has the other
/// robot's move in front of it, so the two never wait for each other because of this test.
/// </para>
/// Pure: no clock, no state. Zones are bits of a mask.
/// </summary>
public static class SafeState
{
    /// <summary>More zones than this do not fit in a mask: the test is left out.</summary>
    public const int MaxZones = 64;

    /// <summary>A robot's plan as the zones its body touches at each sample, and whether it may stop there.</summary>
    public sealed record Way(ImmutableArray<(double X, double Y)> Points, ImmutableArray<ulong> Zones, ImmutableArray<bool> MayStop)
    {
        public int Count => Zones.Length;

        /// <summary>The sample nearest to (x, y), from <paramref name="from"/> on.</summary>
        public int Nearest(double x, double y, int from = 0)
        {
            var best = from;
            var least = double.MaxValue;
            for (var i = from; i < Points.Length; i++)
            {
                var d = (Points[i].X - x) * (Points[i].X - x) + (Points[i].Y - y) * (Points[i].Y - y);
                if (d < least)
                {
                    (best, least) = (i, d);
                }
            }

            return best;
        }

        /// <summary>The way between two samples, in metres.</summary>
        public double MetersBetween(int from, int to)
        {
            var sum = 0.0;
            for (var i = from + 1; i <= to; i++)
            {
                sum += Math.Sqrt(Math.Pow(Points[i].X - Points[i - 1].X, 2) + Math.Pow(Points[i].Y - Points[i - 1].Y, 2));
            }

            return sum;
        }

        /// <summary>
        /// Where it stands as the zones it holds see it: a robot the gate stopped at the edge of what it holds reaches over
        /// that edge with its margin, and must not count as being in the next zone already.
        /// </summary>
        public int Inside(int at, ulong held)
        {
            for (var i = at; i >= 0; i--)
            {
                if ((Zones[i] & ~held) == 0)
                {
                    return i;
                }
            }

            return at;
        }

        /// <summary>The last sample the robot drives to with the zones it holds.</summary>
        public int EndOfGrant(int from, ulong held)
        {
            var i = Inside(from, held);
            while (i + 1 < Count && (Zones[i + 1] & ~held) == 0)
            {
                i++;
            }

            return i;
        }

        /// <summary>
        /// Where it drives to once it also gets <paramref name="zone"/>, and what it holds there (a corridor is taken through
        /// to where it may stop). It stops short of a zone the other robot has (<paramref name="taken"/>); null when the zone
        /// is not on the rest of its way.
        /// </summary>
        public (int End, ulong Held)? EndWith(int from, ulong held, ulong zone, ulong taken)
        {
            var start = Inside(from, held);
            var reached = false;
            held |= zone;
            var end = start;
            for (var i = start; i < Count; i++)
            {
                reached |= (Zones[i] & zone) != 0;
                if ((Zones[i] & ~held & taken) != 0)
                {
                    break;
                }

                // Past the zone it goes on only with what it has by then: the next zone is asked for on its own. In a
                // corridor it takes every zone up to where it may stop.
                if ((Zones[i] & ~held) != 0 && reached && MayStop[end])
                {
                    break;
                }

                held |= Zones[i];
                end = i;
            }

            return reached ? (end, held) : null;
        }
    }

    /// <summary>
    /// One of the two robots can still get to the end of its way, the other one moving on or waiting as needed. Each robot
    /// goes from a place it may stop at to the next one, and takes only zones the other one is not in.
    /// </summary>
    /// <param name="heldA">The zones it holds where it starts: one its margin only reaches is not its own yet.</param>
    /// <param name="heldB">The same for the other one.</param>
    public static bool OneCanFinish(Way a, int fromA, ulong heldA, Way b, int fromB, ulong heldB)
    {
        ulong InA(int i) => i == fromA ? a.Zones[i] & heldA : a.Zones[i];
        ulong InB(int j) => j == fromB ? b.Zones[j] & heldB : b.Zones[j];
        var seen = new bool[a.Count * b.Count];
        var open = new Stack<(int A, int B)>();
        open.Push((fromA, fromB));
        while (open.Count > 0)
        {
            var (i, j) = open.Pop();
            if (i >= a.Count - 1 || j >= b.Count - 1)
            {
                return true;
            }

            if (seen[i * b.Count + j])
            {
                continue;
            }

            seen[i * b.Count + j] = true;
            if (NextStop(a, i, InA(i), InB(j)) is { } ni)
            {
                open.Push((ni, j));
            }

            if (NextStop(b, j, InB(j), InA(i)) is { } nj)
            {
                open.Push((i, nj));
            }
        }

        return false;
    }

    /// <summary>The next place it may stop at, or null when the way there needs a zone the other robot is in.</summary>
    private static int? NextStop(Way way, int from, ulong mine, ulong taken)
    {
        // What it is in already (mine) is not asked for again.
        var i = from;
        do
        {
            i++;
            if ((way.Zones[i] & ~mine & taken) != 0)
            {
                return null;
            }
        }
        while (!way.MayStop[i] && i + 1 < way.Count);

        return i;
    }

    /// <summary>
    /// With <paramref name="zone"/> given to <paramref name="robot"/> neither of the two can finish its way. Also when that
    /// was so before (each one's goal lies behind the other one): then it stays where it may stop, with room between the
    /// two for one of them to be sent out of the way, instead of driving up to the other one's nose. Only a robot inside a
    /// corridor, where it may not stop, drives on to the end of it as it always did.
    /// </summary>
    /// <param name="end">Where the robot's grant ends now.</param>
    /// <param name="otherEnd">Where the other robot's grant ends.</param>
    public static bool MakesLockCertain(
        Way robot, int at, int end, ulong held, ulong zone, Way other, int otherEnd, ulong otherHeld)
    {
        if (robot.Count == 0 || other.Count == 0 || robot.EndWith(at, held, zone, otherHeld) is not { } after)
        {
            return false;
        }

        return !OneCanFinish(robot, Math.Max(after.End, end), after.Held, other, otherEnd, otherHeld)
               && (robot.MayStop[robot.Inside(at, held)] || OneCanFinish(robot, end, held, other, otherEnd, otherHeld));
    }
}

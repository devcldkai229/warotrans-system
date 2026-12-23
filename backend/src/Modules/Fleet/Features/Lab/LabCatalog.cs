namespace WaroTrans.Fleet.Features.Lab;

public sealed class LabOptions
{
    public const string SectionName = "Lab";

    /// <summary>Test benches only. Off: no /api/lab routes at all (404) and nothing can be injected.</summary>
    public bool Enabled { get; set; }

    /// <summary>
    /// A Production Host refuses the Lab unless this is set as well (owner decision 2026-12-09: the defence demo injects
    /// faults on the production fleet). Both robots must also run with LAB_ENABLED=true to obey robot-side faults.
    /// </summary>
    public bool AllowInProduction { get; set; }
}

public static class LabExecutors
{
    /// <summary>The robot's gateway applies it (it must run with LAB_ENABLED=true); it ends by itself after the TTL.</summary>
    public const string Robot = "ROBOT";

    /// <summary>The backend applies it (traffic phantom).</summary>
    public const string Host = "HOST";

    /// <summary>A person does it (wrong scan, nobody confirms, Host restart); the Lab only records when.</summary>
    public const string Operator = "OPERATOR";
}

/// <param name="Expected">Detector(s) the AI should raise (grading only, never shown to the AI).</param>
/// <param name="RobotCount">Robots the scenario needs (2: both robots of one request).</param>
/// <param name="MaxTtlSeconds">The longest it may last (a breakdown stays for a whole payload recovery demo).</param>
public sealed record LabScenario(
    string Id,
    string Title,
    string Description,
    string Executor,
    int DefaultTtlSeconds,
    IReadOnlyList<string> Expected,
    IReadOnlyDictionary<string, string> DefaultParameters,
    int RobotCount = 1,
    int MaxTtlSeconds = LabCatalog.DefaultMaxTtlSeconds);

/// <summary>
/// Faults that can be injected. Only the ones that stop the robot at once AND make it report a fault are offered (owner
/// decision 2026-12-23): the others (network loss, frozen MOVE, wrong map, phantom reservation, clock jump, late results,
/// operator mistakes) leave a robot silent or half working in the middle of the floor, which is no use on the live fleet.
/// An id that is not listed here is refused (lab_scenario_unknown), whoever asks for it.
/// </summary>
public static class LabCatalog
{
    private static readonly Dictionary<string, string> None = [];

    public const int DefaultMaxTtlSeconds = 900;

    /// <summary>PR-01 lasts until it is stopped (an hour at most): a payload recovery takes people several minutes.</summary>
    public const int BreakdownMaxTtlSeconds = 3600;

    public static readonly IReadOnlyList<LabScenario> All =
    [
        new("PR-01", "Robot breaks down",
            "The robot stops dead, reports ROBOT_DRIVE_FAULT and its running NAVIGATE fails, as with a broken drive: a " +
            "simulated robot, or a real one whose gateway runs with LAB_ENABLED=true (its authority gate drops every " +
            "velocity and it refuses NAVIGATE / STEP_BACK). Cargo stays on it: open a payload recovery. Stop the injection " +
            "and the robot drives again on its next grant. Inject it on any robot, or on each of them.",
            LabExecutors.Robot, BreakdownMaxTtlSeconds, ["NAV_ABORT_LOOP"], None, MaxTtlSeconds: BreakdownMaxTtlSeconds),
    ];

    public static LabScenario? Find(string id) =>
        All.FirstOrDefault(s => string.Equals(s.Id, id, StringComparison.OrdinalIgnoreCase));
}

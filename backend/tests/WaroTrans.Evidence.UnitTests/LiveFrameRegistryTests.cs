using Microsoft.Extensions.Options;
using WaroTrans.Evidence.Recorder.Features.Live;

namespace WaroTrans.Evidence.UnitTests;

/// <summary>Cloud Live Camera relay: frames only while a viewer holds a lease, rate-capped, never stale.</summary>
public sealed class LiveFrameRegistryTests
{
    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 12, 8, 9, 0, 0, TimeSpan.Zero);

        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static readonly byte[] Jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0xFF, 0xD9];
    private readonly Clock _clock = new();

    private LiveFrameRegistry Registry(LiveCameraOptions? options = null) =>
        new(Options.Create(options ?? new LiveCameraOptions()), _clock);

    [Fact]
    public void Without_a_viewer_frames_are_refused_and_nothing_is_kept()
    {
        var registry = Registry();
        Assert.False(registry.IsWanted("RBT-001"));
        Assert.Equal(LiveFrameRegistry.AcceptResult.NoViewer, registry.Accept("RBT-001", Jpeg, _clock.Now));
        Assert.Null(registry.Latest("RBT-001"));
    }

    [Fact]
    public void A_lease_makes_the_robot_wanted_until_it_ends()
    {
        var registry = Registry();
        var until = registry.Lease("RBT-001");
        Assert.Equal(_clock.Now.AddSeconds(15), until);
        Assert.True(registry.IsWanted("rbt-001")); // robot codes are case-insensitive
        Assert.False(registry.IsWanted("RBT-002"));

        _clock.Now = until.AddMilliseconds(1);
        Assert.False(registry.IsWanted("RBT-001"));
    }

    [Fact]
    public void Lease_length_is_clamped()
    {
        Assert.Equal(_clock.Now.AddSeconds(60), Registry(new LiveCameraOptions { LeaseSeconds = 3600 }).Lease("RBT-001"));
        Assert.Equal(_clock.Now.AddSeconds(5), Registry(new LiveCameraOptions { LeaseSeconds = 0 }).Lease("RBT-001"));
    }

    [Fact]
    public void Frames_faster_than_the_cap_are_refused()
    {
        var registry = Registry(new LiveCameraOptions { MaxFps = 3 });
        registry.Lease("RBT-001");
        Assert.Equal(LiveFrameRegistry.AcceptResult.Accepted, registry.Accept("RBT-001", Jpeg, _clock.Now));

        _clock.Now = _clock.Now.AddMilliseconds(100);
        Assert.Equal(LiveFrameRegistry.AcceptResult.TooFast, registry.Accept("RBT-001", Jpeg, _clock.Now));

        _clock.Now = _clock.Now.AddMilliseconds(300);
        Assert.Equal(LiveFrameRegistry.AcceptResult.Accepted, registry.Accept("RBT-001", Jpeg, _clock.Now));
    }

    [Fact]
    public void A_frame_older_than_the_ttl_is_never_shown_as_live()
    {
        var registry = Registry(new LiveCameraOptions { FrameTtlSeconds = 3, LeaseSeconds = 60 });
        registry.Lease("RBT-001");
        registry.Accept("RBT-001", Jpeg, _clock.Now);
        var first = registry.Latest("RBT-001");
        Assert.NotNull(first);

        _clock.Now = _clock.Now.AddSeconds(3.5);
        Assert.Null(registry.Latest("RBT-001"));
    }

    [Fact]
    public void An_implausible_robot_capture_time_is_replaced_by_the_receive_time()
    {
        var registry = Registry();
        registry.Lease("RBT-001");
        // A robot clock 10 minutes fast must not make its frame look fresh for 10 minutes.
        registry.Accept("RBT-001", Jpeg, _clock.Now.AddMinutes(10));
        Assert.Equal(_clock.Now, registry.Latest("RBT-001")!.CapturedAtUtc);
    }

    [Fact]
    public void Sequence_numbers_increase_and_the_lease_ending_drops_the_frame()
    {
        var registry = Registry();
        registry.Lease("RBT-001");
        registry.Accept("RBT-001", Jpeg, _clock.Now);
        var a = registry.Latest("RBT-001")!.Sequence;
        _clock.Now = _clock.Now.AddSeconds(1);
        registry.Accept("RBT-001", Jpeg, _clock.Now);
        Assert.True(registry.Latest("RBT-001")!.Sequence > a);

        _clock.Now = _clock.Now.AddSeconds(30);
        Assert.Equal(LiveFrameRegistry.AcceptResult.NoViewer, registry.Accept("RBT-001", Jpeg, _clock.Now));
        Assert.Null(registry.Latest("RBT-001"));
    }
}

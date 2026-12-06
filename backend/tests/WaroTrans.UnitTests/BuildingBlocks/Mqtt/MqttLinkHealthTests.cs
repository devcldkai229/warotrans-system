using MQTTnet;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Options;
using MsOptions = Microsoft.Extensions.Options.Options;

namespace WaroTrans.UnitTests.BuildingBlocks.Mqtt;

/// <summary>2026-12-05: robot silence is judged only while the Host's own broker link is known to work.</summary>
public class MqttLinkHealthTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 5, 10, 0, 0, TimeSpan.Zero);

    private static MqttLinkHealth Tracked()
    {
        var link = new MqttLinkHealth(MsOptions.Create(new MqttOptions { HeartbeatTimeoutSeconds = 5 }));
        link.Track();
        return link;
    }

    [Fact]
    public void Without_a_subscriber_nothing_changes_silence_is_judged_as_before()
    {
        var link = new MqttLinkHealth(MsOptions.Create(new MqttOptions()));

        Assert.True(link.Steady(T0));
        Assert.Equal(T0.AddMinutes(-5), link.SilentSince(T0.AddMinutes(-5)));
    }

    [Fact]
    public void With_the_guard_off_silence_is_judged_although_the_link_was_never_proven()
    {
        var link = new MqttLinkHealth(MsOptions.Create(new MqttOptions { SilenceNeedsLink = false }));
        link.Track();

        Assert.False(link.IsTracked);
        Assert.True(link.Steady(T0));
    }

    [Fact]
    public void A_link_never_proven_is_not_steady()
    {
        Assert.False(Tracked().Steady(T0));
    }

    [Fact]
    public void A_link_is_steady_only_after_it_held_for_three_heartbeat_timeouts()
    {
        var link = Tracked();
        link.Proven(T0);
        link.Proven(T0.AddSeconds(14));
        Assert.False(link.Steady(T0.AddSeconds(14)));

        link.Proven(T0.AddSeconds(15));
        Assert.True(link.Steady(T0.AddSeconds(15)));
    }

    [Fact]
    public void Without_fresh_proof_the_link_is_not_trusted_even_if_no_loss_was_reported()
    {
        var link = Tracked();
        link.Proven(T0);
        link.Proven(T0.AddSeconds(20));

        Assert.True(link.Steady(T0.AddSeconds(23)));
        Assert.False(link.Steady(T0.AddSeconds(24)));   // nothing for 4 s: the pings went unanswered or stopped
    }

    [Fact]
    public void A_loss_starts_the_settle_time_over()
    {
        var link = Tracked();
        link.Proven(T0);
        link.Proven(T0.AddSeconds(60));
        Assert.True(link.Lost());
        Assert.False(link.Lost());                      // reported once
        Assert.False(link.Steady(T0.AddSeconds(61)));

        link.Proven(T0.AddSeconds(90));
        Assert.Equal(T0.AddSeconds(90), link.UpSince);
        Assert.False(link.Steady(T0.AddSeconds(100)));
        link.Proven(T0.AddSeconds(105));
        Assert.True(link.Steady(T0.AddSeconds(105)));
    }

    [Fact]
    public void Silence_counts_from_when_the_host_could_hear_again_not_from_the_robots_last_message()
    {
        var link = Tracked();
        link.Proven(T0);

        Assert.Equal(T0, link.SilentSince(T0.AddMinutes(-5)));          // heard before the outage: counts from T0
        Assert.Equal(T0.AddSeconds(3), link.SilentSince(T0.AddSeconds(3)));
        Assert.Equal(T0, link.SilentSince(null));
    }

    [Fact]
    public void Only_the_subscriber_with_a_fixed_client_id_keeps_its_session()
    {
        var iot = new MqttOptions { ClientIdIncludesProcessId = false, PersistentSession = true };
        var laptop = new MqttOptions { ClientIdIncludesProcessId = true, PersistentSession = true };

        Assert.True(MqttConnection.UsesPersistentSession(iot, MqttConnection.SubscriberRole));
        Assert.False(MqttConnection.UsesPersistentSession(iot, MqttConnection.PublisherRole));
        Assert.False(MqttConnection.UsesPersistentSession(laptop, MqttConnection.SubscriberRole));
        Assert.False(MqttConnection.UsesPersistentSession(new MqttOptions { ClientIdIncludesProcessId = false },
            MqttConnection.SubscriberRole));

        Assert.False(MqttConnection.Configure(new MqttClientOptionsBuilder(), iot, MqttConnection.SubscriberRole).Build().CleanSession);
        Assert.True(MqttConnection.Configure(new MqttClientOptionsBuilder(), iot, MqttConnection.PublisherRole).Build().CleanSession);
        Assert.True(MqttConnection.Configure(new MqttClientOptionsBuilder(), laptop, MqttConnection.SubscriberRole).Build().CleanSession);
    }
}

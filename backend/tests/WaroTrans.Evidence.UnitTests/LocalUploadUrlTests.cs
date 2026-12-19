using WaroTrans.Evidence.Storage;

namespace WaroTrans.Evidence.UnitTests;

public class LocalUploadUrlTests
{
    private const string Granted = "http://localhost:5095/api/evidence/local-store/objects?key=raw%2Fa.avi&size=10&sha256=ab&exp=1&sig=xyz";

    [Theory]
    [InlineData("10.3.85.195:5095", "http://10.3.85.195:5095/api/evidence/local-store/objects?key=raw%2Fa.avi&size=10&sha256=ab&exp=1&sig=xyz")]
    [InlineData("LAPTOP-Q0QAV6GM.local:5095", "http://LAPTOP-Q0QAV6GM.local:5095/api/evidence/local-store/objects?key=raw%2Fa.avi&size=10&sha256=ab&exp=1&sig=xyz")]
    public void A_loopback_upload_url_follows_the_host_the_robot_called(string requestHost, string expected) =>
        Assert.Equal(expected, LocalObjectStore.ReachableFrom(Granted, "http", requestHost));

    [Theory]
    [InlineData("localhost:5095")]
    [InlineData("127.0.0.1:5095")]
    [InlineData("[::1]:5095")]
    [InlineData("")]
    public void A_caller_on_the_same_machine_keeps_the_configured_url(string requestHost) =>
        Assert.Equal(Granted, LocalObjectStore.ReachableFrom(Granted, "http", requestHost));

    [Fact]
    public void A_configured_lan_address_is_never_rewritten()
    {
        const string lan = "http://192.168.1.5:5095/api/evidence/local-store/objects?key=k&sig=s";
        Assert.Equal(lan, LocalObjectStore.ReachableFrom(lan, "http", "10.0.0.9:5095"));
    }
}

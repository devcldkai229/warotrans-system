using System.Net;
using Microsoft.AspNetCore.Http;
using WaroTrans.BuildingBlocks.Http;

namespace WaroTrans.UnitTests.BuildingBlocks.Http;

public sealed class ViewerAddressTests
{
    private const string Secret = "0123456789abcdef0123456789abcdef-origin";

    private static ReverseProxyOptions Trusting() => new()
    {
        TrustCloudFrontProto = true,
        TrustCloudFrontViewerAddress = true,
        OriginVerifyValue = Secret,
    };

    private static DefaultHttpContext Request(string? viewer, string? verify, string peer = "10.0.1.20")
    {
        var context = new DefaultHttpContext();
        context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
        if (viewer is not null)
        {
            context.Request.Headers[ViewerAddress.CloudFrontViewerAddressHeader] = viewer;
        }

        if (verify is not null)
        {
            context.Request.Headers["X-Origin-Verify"] = verify;
        }

        return context;
    }

    [Theory]
    [InlineData("198.51.100.10:46532", "198.51.100.10")]
    [InlineData("198.51.100.10:0", "198.51.100.10")]
    [InlineData("198.51.100.10:65535", "198.51.100.10")]
    [InlineData("2001:db8::1:46532", "2001:db8::1")]
    [InlineData("[2001:db8::1]:46532", "2001:db8::1")]
    [InlineData("2001:db8:85a3::8a2e:370:7334:443", "2001:db8:85a3::8a2e:370:7334")]
    [InlineData("::ffff:198.51.100.7:1234", "198.51.100.7")]
    [InlineData("  203.0.113.5:80  ", "203.0.113.5")]
    public void Parses_ipv4_ipv6_and_bracketed_forms(string header, string expected)
    {
        Assert.True(ViewerAddress.TryParse(header, out var ip));
        Assert.Equal(IPAddress.Parse(expected), ip);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("198.51.100.10")]            // no port
    [InlineData("198.51.100.10:")]           // empty port
    [InlineData("198.51.100.10:65536")]      // port out of range
    [InlineData("198.51.100.10:123456")]
    [InlineData("198.51.100.10:-1")]
    [InlineData("198.51.100.10:+80")]
    [InlineData("198.51.100.10:8a")]
    [InlineData("example.com:443")]          // not an IP
    [InlineData("[2001:db8::1]46532")]       // bracket without colon
    [InlineData("[2001:db8::1:46532")]       // unclosed bracket
    [InlineData("fe80::1%eth0:443")]         // zone ids are never sent by CloudFront
    [InlineData("1.2.3.4, 5.6.7.8:80")]      // a list is not a viewer address
    [InlineData(":443")]
    public void Rejects_malformed_values(string? header)
    {
        Assert.False(ViewerAddress.TryParse(header, out _));
    }

    [Fact]
    public void Header_is_believed_only_with_the_secret_origin_header()
    {
        var options = Trusting();

        var verified = Request("198.51.100.10:5000", Secret);
        Assert.Equal(IPAddress.Parse("198.51.100.10"), ViewerAddress.Resolve(verified, options));

        // Anyone who reaches the container directly can send CloudFront-Viewer-Address: it is ignored.
        var spoofed = Request("198.51.100.10:5000", verify: null);
        Assert.Equal(IPAddress.Parse("10.0.1.20"), ViewerAddress.Resolve(spoofed, options));

        var wrongSecret = Request("198.51.100.10:5000", Secret + "x");
        Assert.Equal(IPAddress.Parse("10.0.1.20"), ViewerAddress.Resolve(wrongSecret, options));
    }

    [Fact]
    public void Duplicate_origin_headers_are_not_trusted()
    {
        var context = Request("198.51.100.10:5000", verify: null);
        context.Request.Headers["X-Origin-Verify"] = new Microsoft.Extensions.Primitives.StringValues([Secret, Secret]);
        Assert.False(ViewerAddress.CameThroughCloudFront(context.Request, Trusting()));
    }

    [Fact]
    public void A_short_configured_secret_never_trusts_anything()
    {
        var options = Trusting();
        options.OriginVerifyValue = "short";
        var context = Request("198.51.100.10:5000", "short");
        Assert.False(ViewerAddress.CameThroughCloudFront(context.Request, options));
        Assert.Equal(IPAddress.Parse("10.0.1.20"), ViewerAddress.Resolve(context, options));
    }

    [Fact]
    public void Trust_off_uses_the_tcp_peer_even_with_the_secret()
    {
        var options = Trusting();
        options.TrustCloudFrontViewerAddress = false;
        var context = Request("198.51.100.10:5000", Secret);
        Assert.Equal(IPAddress.Parse("10.0.1.20"), ViewerAddress.Resolve(context, options));
    }

    [Fact]
    public void A_malformed_header_falls_back_to_the_peer()
    {
        var context = Request("not-an-address", Secret);
        Assert.Equal(IPAddress.Parse("10.0.1.20"), ViewerAddress.Resolve(context, Trusting()));
    }

    [Fact]
    public void An_ipv4_mapped_peer_is_reported_as_ipv4()
    {
        var context = Request(viewer: null, verify: null, peer: "::ffff:192.0.2.9");
        Assert.Equal(IPAddress.Parse("192.0.2.9"), ViewerAddress.Resolve(context, new ReverseProxyOptions()));
    }

    [Fact]
    public void Partition_is_the_ipv4_address_or_the_ipv6_slash_64()
    {
        Assert.Equal("198.51.100.10", ViewerAddress.PartitionKey(IPAddress.Parse("198.51.100.10")));
        Assert.Equal("2001:db8:1:2::/64", ViewerAddress.PartitionKey(IPAddress.Parse("2001:db8:1:2:aaaa:bbbb:cccc:dddd")));
        // Rotating the interface identifier inside one /64 stays in the same bucket.
        Assert.Equal(
            ViewerAddress.PartitionKey(IPAddress.Parse("2001:db8:1:2::1")),
            ViewerAddress.PartitionKey(IPAddress.Parse("2001:db8:1:2:ffff::9")));
        Assert.NotEqual(
            ViewerAddress.PartitionKey(IPAddress.Parse("2001:db8:1:2::1")),
            ViewerAddress.PartitionKey(IPAddress.Parse("2001:db8:1:3::1")));
        Assert.Equal("unknown", ViewerAddress.PartitionKey(null));
    }

    [Fact]
    public void Source_port_does_not_change_the_partition()
    {
        Assert.True(ViewerAddress.TryParse("198.51.100.10:1111", out var a));
        Assert.True(ViewerAddress.TryParse("198.51.100.10:2222", out var b));
        Assert.Equal(ViewerAddress.PartitionKey(a), ViewerAddress.PartitionKey(b));
    }
}

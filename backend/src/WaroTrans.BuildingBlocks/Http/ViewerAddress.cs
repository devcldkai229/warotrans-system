using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Http;

namespace WaroTrans.BuildingBlocks.Http;

/// <summary>
/// The viewer's IP as far as it can be trusted (see <see cref="ReverseProxyOptions"/>), and the rate-limit partition of
/// it. <c>CloudFront-Viewer-Address</c> is "IP:port": <c>198.51.100.10:46532</c>, or for IPv6 the address followed by
/// ":port" (<c>2001:db8::1:46532</c>), and a bracketed form <c>[2001:db8::1]:46532</c> is accepted as well.
/// </summary>
public static class ViewerAddress
{
    public const string CloudFrontViewerAddressHeader = "CloudFront-Viewer-Address";
    public const string CloudFrontProtoHeader = "CloudFront-Forwarded-Proto";

    /// <summary>True only when the request carries the configured secret origin header (fixed-time comparison).</summary>
    public static bool CameThroughCloudFront(HttpRequest request, ReverseProxyOptions options)
    {
        if (options.OriginVerifyValue.Length < ReverseProxyOptions.MinimumOriginVerifyLength)
        {
            return false;
        }

        var sent = request.Headers[options.OriginVerifyHeader];
        if (sent.Count != 1 || sent[0] is not { } value)
        {
            return false;
        }

        return CryptographicOperations.FixedTimeEquals(
            Encoding.UTF8.GetBytes(value), Encoding.UTF8.GetBytes(options.OriginVerifyValue));
    }

    /// <summary>
    /// The viewer IP: CloudFront's header on a verified CloudFront request when trusted, otherwise the TCP peer.
    /// An IPv4 address seen as IPv4-mapped IPv6 is returned as IPv4.
    /// </summary>
    public static IPAddress? Resolve(HttpContext context, ReverseProxyOptions options)
    {
        if (options.TrustCloudFrontViewerAddress
            && CameThroughCloudFront(context.Request, options)
            && TryParse(context.Request.Headers[CloudFrontViewerAddressHeader].ToString(), out var viewer))
        {
            return viewer;
        }

        var peer = context.Connection.RemoteIpAddress;
        return peer is { IsIPv4MappedToIPv6: true } ? peer.MapToIPv4() : peer;
    }

    /// <summary>Parses a CloudFront-Viewer-Address value ("IP:port"); the port is required and must be 0-65535.</summary>
    public static bool TryParse(string? value, out IPAddress address)
    {
        address = IPAddress.None;
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var text = value.Trim();
        string host;
        string port;
        if (text.StartsWith('['))
        {
            var close = text.IndexOf(']', StringComparison.Ordinal);
            if (close < 0 || close + 1 >= text.Length || text[close + 1] != ':')
            {
                return false;
            }

            host = text[1..close];
            port = text[(close + 2)..];
        }
        else
        {
            var colon = text.LastIndexOf(':');
            if (colon <= 0)
            {
                return false;
            }

            host = text[..colon];
            port = text[(colon + 1)..];
        }

        if (port.Length is 0 or > 5
            || !port.All(char.IsAsciiDigit)
            || !int.TryParse(port, NumberStyles.None, CultureInfo.InvariantCulture, out var number)
            || number > 65535)
        {
            return false;
        }

        if (host.Contains('%', StringComparison.Ordinal) || !IPAddress.TryParse(host, out var parsed))
        {
            return false;
        }

        // "1.2.3.4" must not come back from a host part that only looked like IPv4 inside an IPv6 literal, and the
        // other way round: the family has to match the text.
        var looksV6 = host.Contains(':', StringComparison.Ordinal);
        if (looksV6 != (parsed.AddressFamily == AddressFamily.InterNetworkV6))
        {
            return false;
        }

        address = parsed.IsIPv4MappedToIPv6 ? parsed.MapToIPv4() : parsed;
        return true;
    }

    /// <summary>
    /// Rate-limit partition: the full IPv4 address, or the /64 network of an IPv6 address (one subscriber usually holds
    /// a whole /64, so per-address limits would be trivial to rotate around).
    /// </summary>
    public static string PartitionKey(IPAddress? address)
    {
        if (address is null)
        {
            return "unknown";
        }

        if (address.AddressFamily != AddressFamily.InterNetworkV6)
        {
            return address.ToString();
        }

        var bytes = address.GetAddressBytes();
        Array.Clear(bytes, 8, 8);
        return new IPAddress(bytes) + "/64";
    }
}

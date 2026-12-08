namespace WaroTrans.BuildingBlocks.Http;

/// <summary>
/// How far the app trusts what CloudFront says about the viewer (section <c>ReverseProxy</c>).
/// In AWS the path is viewer -> CloudFront -> ALB -> container: the TCP peer and every X-Forwarded-For hop the app can
/// verify are AWS addresses, so the viewer's own IP and scheme only exist in CloudFront's headers. Those headers are
/// believed only on a request that also carries the secret origin header CloudFront adds (<see cref="OriginVerifyHeader"/>
/// = <see cref="OriginVerifyValue"/>); anything else could have been sent by anyone who reaches the container.
/// </summary>
public sealed class ReverseProxyOptions
{
    public const string SectionName = "ReverseProxy";
    public const int MinimumOriginVerifyLength = 32;

    /// <summary>Take the request scheme from <c>CloudFront-Forwarded-Proto</c> (secure cookies behind CloudFront).</summary>
    public bool TrustCloudFrontProto { get; set; }

    /// <summary>Take the viewer IP from <c>CloudFront-Viewer-Address</c> (rate limits, audit).</summary>
    public bool TrustCloudFrontViewerAddress { get; set; }

    public string OriginVerifyHeader { get; set; } = "X-Origin-Verify";

    /// <summary>The secret CloudFront adds to every origin request (Secrets Manager). Never logged.</summary>
    public string OriginVerifyValue { get; set; } = string.Empty;
}

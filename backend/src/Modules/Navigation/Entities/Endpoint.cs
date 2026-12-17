using WaroTrans.Navigation.Enums;

namespace WaroTrans.Navigation.Entities;

public sealed class Endpoint
{
    public Guid Id { get; set; }
    public Guid MapVersionId { get; set; }
    public string Code { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public EndpointType EndpointType { get; set; }
    public double X { get; set; }
    public double Y { get; set; }
    public double Yaw { get; set; }
    public double PositionTolerance { get; set; }
    public double YawTolerance { get; set; }
    public bool IsEnabled { get; set; }

    /// <summary>
    /// 2026-12-14 (operator, review requirement): every endpoint keeps the heading drawn on the map and the robot
    /// must arrive on it. An endpoint whose yaw tolerance is PI (180 deg) accepts any heading (position only).
    /// 2026-11-29 to 2026-12-14 only parking, charger and queue points had a heading.
    /// </summary>
    public static bool TypeHasHeading(EndpointType type) => true;

    /// <summary>A yaw tolerance this close to PI means "any heading".</summary>
    public const double AnyHeadingTolerance = Math.PI - 1e-6;

    /// <summary>The robot must stand on this endpoint's heading (yaw tolerance below PI).</summary>
    public static bool RequiresHeading(double yawTolerance) => yawTolerance < AnyHeadingTolerance;

    /// <summary>
    /// Endpoint of the source map this one was cloned from (new id; code from the system code generator).
    /// On publish, storage locations bound to the source endpoint (or its own sources) move to this one.
    /// </summary>
    public Guid? SourceEndpointId { get; set; }

    /// <summary>
    /// Set in a DRAFT map: the code of the storage location to create for this Endpoint when the map is published
    /// (a location may only point at a published Endpoint). Cleared once the location exists.
    /// </summary>
    public string? StorageLocationCode { get; set; }
}

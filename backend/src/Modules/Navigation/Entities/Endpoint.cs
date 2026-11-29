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
    /// 2026-11-29 (operator): parking, charger and queue points have a heading the robot must stand on; every other
    /// endpoint (shelf, INBOUND, OUTBOUND, inspection) is a position only (yaw 0, any heading accepted).
    /// </summary>
    public static bool TypeHasHeading(EndpointType type) =>
        type is EndpointType.PARK or EndpointType.CHARGER or EndpointType.QUEUE;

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

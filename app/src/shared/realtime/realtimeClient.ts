import {
  HubConnection,
  HubConnectionBuilder,
  HubConnectionState,
  LogLevel,
  HttpTransportType,
} from '@microsoft/signalr';
import { getApiBaseUrl, getAccessToken, getBearerToken, getFreshAccessToken } from '../api/client';

export interface JobUpdatedRealtimeEvent {
  jobId: string;
  kind: 'job' | 'step';
  status: string;
  jobStepId?: string;
  stepKey?: string;
  jobNo?: string;
  robotId?: string | null;
  failureCode?: string | null;
  errorCode?: string | null;
  occurredAt?: string;
}

export interface RobotConnectivityEvent {
  robotId: string;
  robotCode: string;
  isOnline: boolean;
  status: string;
  lastHeartbeatAt: string | null;
}

export interface RobotTelemetryEvent {
  robotId: string;
  robotCode: string;
  poseX: number;
  poseY: number;
  poseYaw: number;
  batteryPercent: number | null;
  linearVelocity?: number | null;
  angularVelocity?: number | null;
  navigationStatus: string | null;
  localizationStatus: string | null;
  lastTelemetryAt: string | null;
}

export interface LiveNotificationEvent {
  id: string;
  kind?: string;
  category: 'ROBOT_ARRIVED' | 'HAZARD' | 'JOB_ASSIGNED' | 'BATTERY_LOW' | 'SYSTEM';
  title: string;
  message: string;
  timeLabel: string;
  robotId?: string;
  jobId?: string;
  entityType?: string | null;
  entityId?: string | null;
  createdAt?: string;
  isRead: boolean;
}

/** Payload of the hub's "notificationCreated". */
export interface ServerNotificationEvent {
  id: string;
  type: string;
  kind: string;
  title: string;
  content: string;
  entityType?: string | null;
  entityId?: string | null;
  route?: string | null;
  createdAt: string;
  isRead?: boolean;
}

/** Maps a server notification onto the app's live-notification shape. */
export function toLiveNotification(data: ServerNotificationEvent): LiveNotificationEvent {
  const category: LiveNotificationEvent['category'] =
    data.kind === 'ROBOT_BATTERY_LOW' ? 'BATTERY_LOW'
      : data.kind === 'HANDOVER_ROBOT_ARRIVED' ? 'ROBOT_ARRIVED'
      : data.kind === 'ISSUE_ASSIGNED' || data.kind === 'JOB_STEP_WAITING_FOR_PERSON' || data.kind.startsWith('HANDOVER_') ? 'JOB_ASSIGNED'
        : data.kind === 'WAREHOUSE_HAZARD' || data.kind === 'JOB_RECOVERY_REQUIRED' || (data.kind.startsWith('ISSUE') && data.kind !== 'ISSUE_RESOLVED') ? 'HAZARD'
          : 'SYSTEM';
  return {
    id: data.id,
    kind: data.kind,
    category,
    title: data.title,
    message: data.content,
    timeLabel: Number.isFinite(Date.parse(data.createdAt))
      ? new Date(data.createdAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : 'Time Unavailable',
    robotId: data.entityType === 'ROBOT' ? data.entityId ?? undefined : undefined,
    jobId: data.entityType === 'JOB' ? data.entityId ?? undefined : undefined,
    entityType: data.entityType,
    entityId: data.entityId,
    createdAt: data.createdAt,
    isRead: data.isRead === true,
  };
}

/** RTM-02 "transportRequestUpdated": the request moved; refetch it from the API (the event carries no full state). */
export interface TransportStatusEvent {
  transportRequestId: string;
  kind: 'request' | 'detail' | 'cancelled' | 'rejected';
  requestCode: string;
  status: string;
  containerId?: string | null;
  detailStatus?: string | null;
  occurredAt: string;
}

/** "robotHealthUpdated" (SignalRRobotRealtimeNotifier): the robot's overall health changed (OK / WARNING / CRITICAL …). */
export interface RobotHealthEvent {
  robotId: string;
  robotCode: string;
  overall: string;
}

/** "trafficUpdated" (SignalRTrafficRealtimeNotifier): a grant, wait or release for a robot / job (the reason says why it waits). */
export interface TrafficUpdatedEvent {
  eventType: string;
  robotId?: string | null;
  jobId?: string | null;
  jobStepId?: string | null;
  resourceId?: string | null;
  segmentEdgeIds?: string[] | null;
  reason?: string | null;
  occurredAt: string;
}

export interface HandoverStopsChangedEvent {
  jobId: string;
  stopId: string;
}

export type RealtimeEventHandler<T> = (data: T) => void;

class RealtimeClient {
  private connection: HubConnection | null = null;
  private isConnecting = false;

  private connectivityListeners = new Set<RealtimeEventHandler<RobotConnectivityEvent>>();
  private telemetryListeners = new Set<RealtimeEventHandler<RobotTelemetryEvent>>();
  private notificationListeners = new Set<RealtimeEventHandler<LiveNotificationEvent>>();
  private transportStatusListeners = new Set<RealtimeEventHandler<TransportStatusEvent>>();
  private jobUpdatedListeners = new Set<RealtimeEventHandler<JobUpdatedRealtimeEvent>>();
  private handoverStopsChangedListeners = new Set<RealtimeEventHandler<HandoverStopsChangedEvent>>();
  private healthListeners = new Set<RealtimeEventHandler<RobotHealthEvent>>();
  private trafficListeners = new Set<RealtimeEventHandler<TrafficUpdatedEvent>>();
  private connectionStateListeners = new Set<(connected: boolean) => void>();

  public get isConnected(): boolean {
    return this.connection?.state === HubConnectionState.Connected;
  }

  public async start(): Promise<void> {
    if (this.connection?.state === HubConnectionState.Connected || this.isConnecting) {
      return;
    }

    this.isConnecting = true;
    const token = getAccessToken();
    if (!token) {
      this.isConnecting = false;
      return;
    }

    const baseUrl = getApiBaseUrl();
    const hubUrl = `${baseUrl.replace(/\/$/, '')}/hubs/notifications`;
    let conn: HubConnection | null = null;

    try {
      conn = new HubConnectionBuilder()
        .withUrl(hubUrl, {
          // Refreshed first when about to expire: the server closes the connection when its token expires (RTM-01).
          accessTokenFactory: async () => (await getFreshAccessToken()) ?? '',
          transport: HttpTransportType.WebSockets | HttpTransportType.LongPolling,
        })
        .withAutomaticReconnect([0, 2000, 5000, 10000, 30000])
        .configureLogging(LogLevel.None)
        .build();
      this.connection = conn;

      conn.on('robotConnectivityChanged', (data: RobotConnectivityEvent) => {
        this.connectivityListeners.forEach((fn) => fn(data));
      });

      conn.on('robotTelemetryUpdated', (data: RobotTelemetryEvent) => {
        this.telemetryListeners.forEach((fn) => fn(data));
      });

      // Backend NotificationsHub sends "notificationCreated" to the person / role it is for (OPS-03).
      conn.on('notificationCreated', (data: ServerNotificationEvent) => {
        const event = toLiveNotification(data);
        this.notificationListeners.forEach((fn) => fn(event));
      });

      conn.on('notificationReceived', (data: LiveNotificationEvent) => {
        this.notificationListeners.forEach((fn) => fn(data));
      });

      conn.on('transportRequestUpdated', (data: TransportStatusEvent) => {
        this.transportStatusListeners.forEach((fn) => fn(data));
      });

      conn.on('transportRequestStatusChanged', (data: TransportStatusEvent) => {
        this.transportStatusListeners.forEach((fn) => fn(data));
      });

      conn.on('jobUpdated', (data: JobUpdatedRealtimeEvent) => {
        this.jobUpdatedListeners.forEach((fn) => fn(data));
      });

      conn.on('handoverStopsChanged', (data: HandoverStopsChangedEvent) => {
        this.handoverStopsChangedListeners.forEach((fn) => fn(data));
      });

      conn.on('robotHealthUpdated', (data: RobotHealthEvent) => {
        this.healthListeners.forEach((fn) => fn(data));
      });

      conn.on('trafficUpdated', (data: TrafficUpdatedEvent) => {
        this.trafficListeners.forEach((fn) => fn(data));
      });

      conn.onreconnecting(() => {
        this.notifyConnectionState(false);
      });

      conn.onreconnected(() => {
        this.notifyConnectionState(true);
      });

      conn.onclose(() => {
        this.notifyConnectionState(false);
      });

      await conn.start();
      if (this.connection === conn) {
        this.isConnecting = false;
        this.notifyConnectionState(true);
      }
    } catch (err) {
      // Ignore intentional cancellation when stop()/restart() is called during negotiation
      if (this.connection === conn) {
        console.warn('Realtime Hub connection offline or unreachable:', hubUrl);
        this.connection = null;
        this.isConnecting = false;
        this.notifyConnectionState(false);
      }
    }
  }

  public async stop(): Promise<void> {
    const conn = this.connection;
    if (conn) {
      this.connection = null;
      this.isConnecting = false;
      this.notifyConnectionState(false);
      try {
        await conn.stop();
      } catch {
        // quiet shutdown
      }
    }
  }

  public async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  public onConnectivityChanged(fn: RealtimeEventHandler<RobotConnectivityEvent>): () => void {
    this.connectivityListeners.add(fn);
    return () => this.connectivityListeners.delete(fn);
  }

  public onTelemetryUpdated(fn: RealtimeEventHandler<RobotTelemetryEvent>): () => void {
    this.telemetryListeners.add(fn);
    return () => this.telemetryListeners.delete(fn);
  }

  public onNotificationReceived(fn: RealtimeEventHandler<LiveNotificationEvent>): () => void {
    this.notificationListeners.add(fn);
    return () => this.notificationListeners.delete(fn);
  }

  public onTransportStatusChanged(fn: RealtimeEventHandler<TransportStatusEvent>): () => void {
    this.transportStatusListeners.add(fn);
    return () => this.transportStatusListeners.delete(fn);
  }

  public onJobUpdated(fn: RealtimeEventHandler<JobUpdatedRealtimeEvent>): () => void {
    this.jobUpdatedListeners.add(fn);
    return () => this.jobUpdatedListeners.delete(fn);
  }

  public onHandoverStopsChanged(fn: RealtimeEventHandler<HandoverStopsChangedEvent>): () => void {
    this.handoverStopsChangedListeners.add(fn);
    return () => this.handoverStopsChangedListeners.delete(fn);
  }

  public onHealthUpdated(fn: RealtimeEventHandler<RobotHealthEvent>): () => void {
    this.healthListeners.add(fn);
    return () => this.healthListeners.delete(fn);
  }

  public onTrafficUpdated(fn: RealtimeEventHandler<TrafficUpdatedEvent>): () => void {
    this.trafficListeners.add(fn);
    return () => this.trafficListeners.delete(fn);
  }

  public onConnectionStateChange(fn: (connected: boolean) => void): () => void {
    this.connectionStateListeners.add(fn);
    fn(this.isConnected);
    return () => this.connectionStateListeners.delete(fn);
  }

  private notifyConnectionState(connected: boolean) {
    this.connectionStateListeners.forEach((fn) => fn(connected));
  }
}

export const realtimeClient = new RealtimeClient();

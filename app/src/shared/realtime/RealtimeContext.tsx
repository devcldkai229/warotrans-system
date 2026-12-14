import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import {
  realtimeClient,
  HandoverStopsChangedEvent,
  RobotConnectivityEvent,
  RobotTelemetryEvent,
  TransportStatusEvent,
  JobUpdatedRealtimeEvent,
  RobotHealthEvent,
  TrafficUpdatedEvent,
} from './realtimeClient';
import { triggerHaptic } from '../utils/haptics';
import { getAccessToken, onSessionChange } from '../api/client';
import { listRobots } from '../api/fleetApi';
import { useNotificationInbox, type NotificationInboxState } from './useNotificationInbox';
import { useHandoverStopHeartbeat } from './useHandoverStopHeartbeat';

export type { HandoverStopsChangedEvent, JobUpdatedRealtimeEvent };

interface RealtimeContextValue extends NotificationInboxState {
  isConnected: boolean;
  robotTelemetry: Record<string, RobotTelemetryEvent>;
  robotConnectivity: Record<string, RobotConnectivityEvent>;
  lastTransportStatus: TransportStatusEvent | null;
  lastJobUpdate: JobUpdatedRealtimeEvent | null;
  lastHandoverStopsChange: HandoverStopsChangedEvent | null;
  /** Latest overall health per robot id (robotHealthUpdated). */
  robotHealth: Record<string, RobotHealthEvent>;
  lastTrafficUpdate: TrafficUpdatedEvent | null;
}

interface RealtimeEventsValue {
  isConnected: boolean;
  lastTransportStatus: TransportStatusEvent | null;
  lastJobUpdate: JobUpdatedRealtimeEvent | null;
  lastHandoverStopsChange: HandoverStopsChangedEvent | null;
}

const RealtimeContext = createContext<RealtimeContextValue | undefined>(undefined);
const RealtimeEventsContext = createContext<RealtimeEventsValue | undefined>(undefined);
const NotificationInboxContext = createContext<NotificationInboxState | undefined>(undefined);

const TELEMETRY_FLUSH_MS = 200;
const BACKGROUND_STOP_GRACE_MS = 8_000;

export function RealtimeProvider({
  children,
  enabled = true,
}: {
  children: React.ReactNode;
  enabled?: boolean;
}) {
  const client = useQueryClient();
  const [isConnected, setIsConnected] = useState(false);
  const [robotTelemetry, setRobotTelemetry] = useState<Record<string, RobotTelemetryEvent>>({});
  const [robotConnectivity, setRobotConnectivity] = useState<Record<string, RobotConnectivityEvent>>({});
  const [robotHealth, setRobotHealth] = useState<Record<string, RobotHealthEvent>>({});
  const [lastTrafficUpdate, setLastTrafficUpdate] = useState<TrafficUpdatedEvent | null>(null);

  const inbox = useNotificationInbox(enabled);
  const [lastTransportStatus, setLastTransportStatus] = useState<TransportStatusEvent | null>(null);
  const [lastJobUpdate, setLastJobUpdate] = useState<JobUpdatedRealtimeEvent | null>(null);
  const [lastHandoverStopsChange, setLastHandoverStopsChange] = useState<HandoverStopsChangedEvent | null>(null);
  const [heartbeatTrigger, setHeartbeatTrigger] = useState(0);
  const [accessToken, setAuthToken] = useState(getAccessToken);
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const appActiveRef = useRef(appActive);
  appActiveRef.current = appActive;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const hadConnectedOnceRef = useRef(false);
  const wasConnectedRef = useRef(false);
  const telemetryVersions = useRef<Record<string, number>>({});
  const pendingTelemetryRef = useRef<Record<string, RobotTelemetryEvent>>({});
  const telemetryFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useHandoverStopHeartbeat(enabled && appActive, accessToken, heartbeatTrigger);

  useEffect(() => {
    const lifecycle = AppState.addEventListener('change', state => setAppActive(state === 'active'));
    return () => { lifecycle.remove(); };
  }, []);

  useEffect(() => {
    if (!enabled || !accessToken || !getAccessToken() || !appActive) {
      return;
    }
    let cancelled = false;
    async function hydrateLiveState() {
      const versions = { ...telemetryVersions.current };
      const fleet = await listRobots().catch(() => null);
      if (cancelled || getAccessToken() !== accessToken) return;
      if (fleet) {
        setRobotTelemetry((prev) => {
          const next = { ...prev };
          fleet.items.forEach((robot) => {
            // A SignalR update received during this fetch is newer than its snapshot.
            if (telemetryVersions.current[robot.code] !== versions[robot.code]) return;
            next[robot.code] = {
              robotId: robot.id, robotCode: robot.code,
              poseX: robot.poseX ?? 0, poseY: robot.poseY ?? 0, poseYaw: robot.poseYaw ?? 0,
              batteryPercent: robot.batteryPercent ?? null,
              navigationStatus: robot.navigationStatus,
              localizationStatus: robot.localizationStatus,
              lastTelemetryAt: robot.lastTelemetryAt,
            };
          });
          return next;
        });
      }
    }
    hydrateLiveState().catch(() => {});
    const poll = setInterval(() => { void hydrateLiveState().catch(() => {}); }, 15000);
    return () => { cancelled = true; clearInterval(poll); };
  }, [enabled, accessToken, appActive, isConnected]);

  useEffect(() => {
    const unsubConnState = realtimeClient.onConnectionStateChange((connected) => {
      const wasConnected = wasConnectedRef.current;
      wasConnectedRef.current = connected;
      setIsConnected(connected);
      if (connected) {
        if (hadConnectedOnceRef.current && !wasConnected) {
          // Recovered from a live drop over HTTPS: immediately reconcile active operational queries.
          void client.invalidateQueries({ queryKey: ['jobs'] });
          void client.invalidateQueries({ queryKey: ['handover-stops'] });
          void client.invalidateQueries({ queryKey: ['handover-stops-mine'] });
          void client.invalidateQueries({ queryKey: ['transport-history'] });
          void client.invalidateQueries({ queryKey: ['map-fleet'] });
        }
        hadConnectedOnceRef.current = true;
      }
    });

    const flushPendingTelemetry = () => {
      telemetryFlushTimerRef.current = null;
      const batch = pendingTelemetryRef.current;
      const codes = Object.keys(batch);
      if (!codes.length) return;
      pendingTelemetryRef.current = {};
      setRobotTelemetry((prev) => ({ ...prev, ...batch }));
    };

    const unsubTelemetry = realtimeClient.onTelemetryUpdated((event) => {
      telemetryVersions.current[event.robotCode] = (telemetryVersions.current[event.robotCode] || 0) + 1;
      pendingTelemetryRef.current[event.robotCode] = event;
      if (!telemetryFlushTimerRef.current) {
        telemetryFlushTimerRef.current = setTimeout(flushPendingTelemetry, TELEMETRY_FLUSH_MS);
      }
    });

    const unsubConnectivity = realtimeClient.onConnectivityChanged((event) => {
      setRobotConnectivity((prev) => ({
        ...prev,
        [event.robotCode]: event,
      }));
    });

    const unsubNotification = realtimeClient.onNotificationReceived((event) => {
      if (appActiveRef.current) {
        triggerHaptic(event.category === 'HAZARD' ? 'warning' : 'tap');
      }
    });

    const unsubTransport = realtimeClient.onTransportStatusChanged((event) => {
      setLastTransportStatus(event);
    });

    const unsubJobUpdate = realtimeClient.onJobUpdated((event) => {
      setLastJobUpdate(event);
      setHeartbeatTrigger((value) => value + 1);
    });

    const unsubHandoverStops = realtimeClient.onHandoverStopsChanged((event) => {
      setLastHandoverStopsChange(event);
      setHeartbeatTrigger((value) => value + 1);
      void client.invalidateQueries({ queryKey: ['handover-stops'] });
      void client.invalidateQueries({ queryKey: ['handover-stops-mine'] });
    });

    const unsubHealth = realtimeClient.onHealthUpdated((event) => {
      if (typeof event?.robotId === 'string') setRobotHealth(prev => ({ ...prev, [event.robotId]: event }));
    });

    const unsubTraffic = realtimeClient.onTrafficUpdated((event) => {
      setLastTrafficUpdate(event);
    });

    const unsubToken = onSessionChange((token) => {
      setAuthToken(token);
      telemetryVersions.current = {};
      pendingTelemetryRef.current = {};
      if (telemetryFlushTimerRef.current) {
        clearTimeout(telemetryFlushTimerRef.current);
        telemetryFlushTimerRef.current = null;
      }
      setRobotTelemetry({});
      setRobotConnectivity({});
      setRobotHealth({});
      setLastTransportStatus(null);
      setLastJobUpdate(null);
      setLastHandoverStopsChange(null);
      setLastTrafficUpdate(null);
      // Only reset live state and reconnect on an actual sign-in / sign-out / account switch,
      // not on silent in-session JWT rotation or while gated behind a forced password change.
      hadConnectedOnceRef.current = false;
      wasConnectedRef.current = false;
      if (enabledRef.current && token && appActiveRef.current) {
        realtimeClient.restart().catch(() => {});
      } else {
        realtimeClient.stop().catch(() => {});
      }
    });

    return () => {
      if (telemetryFlushTimerRef.current) {
        clearTimeout(telemetryFlushTimerRef.current);
        telemetryFlushTimerRef.current = null;
      }
      pendingTelemetryRef.current = {};
      unsubConnState();
      unsubTelemetry();
      unsubConnectivity();
      unsubNotification();
      unsubTransport();
      unsubJobUpdate();
      unsubHandoverStops();
      unsubHealth();
      unsubTraffic();
      unsubToken();
      realtimeClient.stop();
    };
  }, [client]);

  useEffect(() => {
    if (!enabled || !accessToken) {
      void realtimeClient.stop();
      return;
    }
    if (!appActive) {
      // Grace period before closing SignalR in background (avoids rapid reconnect churn on quick app switchers).
      const graceTimer = setTimeout(() => {
        void realtimeClient.stop();
      }, BACKGROUND_STOP_GRACE_MS);
      return () => clearTimeout(graceTimer);
    }
    if (!realtimeClient.isConnected) void realtimeClient.start();
    const retry = setInterval(() => { if (!realtimeClient.isConnected) void realtimeClient.start(); }, 10000);
    return () => clearInterval(retry);
  }, [enabled, accessToken, appActive]);

  const eventsValue = useMemo<RealtimeEventsValue>(
    () => ({
      isConnected,
      lastTransportStatus,
      lastJobUpdate,
      lastHandoverStopsChange,
    }),
    [isConnected, lastTransportStatus, lastJobUpdate, lastHandoverStopsChange],
  );

  const fullValue = useMemo<RealtimeContextValue>(
    () => ({
      isConnected,
      robotTelemetry,
      robotConnectivity,
      ...inbox,
      lastTransportStatus,
      lastJobUpdate,
      lastHandoverStopsChange,
      robotHealth,
      lastTrafficUpdate,
    }),
    [
      isConnected,
      robotTelemetry,
      robotConnectivity,
      inbox,
      lastTransportStatus,
      lastJobUpdate,
      lastHandoverStopsChange,
      robotHealth,
      lastTrafficUpdate,
    ],
  );

  return (
    <NotificationInboxContext.Provider value={inbox}>
      <RealtimeEventsContext.Provider value={eventsValue}>
        <RealtimeContext.Provider value={fullValue}>
          {children}
        </RealtimeContext.Provider>
      </RealtimeEventsContext.Provider>
    </NotificationInboxContext.Provider>
  );
}

export function useRealtime() {
  const context = useContext(RealtimeContext);
  if (!context) throw new Error('useRealtime must be used within a RealtimeProvider');
  return context;
}

/**
 * Subscribe only to the notification inbox without re-rendering on robot telemetry or job ticks.
 */
export function useRealtimeNotifications(): NotificationInboxState {
  const context = useContext(NotificationInboxContext);
  if (!context) throw new Error('useRealtimeNotifications must be used within a RealtimeProvider');
  return context;
}

/**
 * Subscribe only to low-frequency connection / transport / job / handover events without
 * re-rendering on high-frequency robot telemetry ticks.
 */
export function useRealtimeEvents() {
  const context = useContext(RealtimeEventsContext);
  if (!context) throw new Error('useRealtimeEvents must be used within a RealtimeProvider');
  return context;
}

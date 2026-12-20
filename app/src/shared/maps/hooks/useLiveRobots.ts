import { useMemo } from 'react';
import type { RobotTelemetryEvent } from '../../realtime/realtimeClient';
import { useFleetLive } from '../../realtime/telemetryStore';
import type { RobotResponse } from '../../types/contracts';

/** Puts newer live poses into the fleet snapshot; returns the same array when no pose is newer. */
export function mergeLivePoses(robots: RobotResponse[], live: Record<string, RobotTelemetryEvent>): RobotResponse[] {
  let changed = false;
  const merged = robots.map((robot) => {
    const event = live[robot.code];
    if (!event?.lastTelemetryAt || event.robotId !== robot.id
      || ![event.poseX, event.poseY, event.poseYaw].every(Number.isFinite)) return robot;
    const newer = !robot.lastTelemetryAt || Date.parse(event.lastTelemetryAt) > Date.parse(robot.lastTelemetryAt);
    if (!newer) return robot;
    changed = true;
    return {
      ...robot,
      poseX: event.poseX,
      poseY: event.poseY,
      poseYaw: event.poseYaw,
      batteryPercent: event.batteryPercent ?? robot.batteryPercent,
      linearVelocity: typeof event.linearVelocity === 'number' ? event.linearVelocity : robot.linearVelocity,
      angularVelocity: typeof event.angularVelocity === 'number' ? event.angularVelocity : robot.angularVelocity,
      navigationStatus: (event.navigationStatus ?? robot.navigationStatus) as RobotResponse['navigationStatus'],
      localizationStatus: (event.localizationStatus ?? robot.localizationStatus) as RobotResponse['localizationStatus'],
      lastTelemetryAt: event.lastTelemetryAt,
    };
  });
  return changed ? merged : robots;
}

/** The fleet with live poses for the map only: the screen around the map does not render on every pose. */
export function useLiveRobots(robots: RobotResponse[], enabled: boolean): RobotResponse[] {
  const live = useFleetLive(0, enabled);
  return useMemo(() => (enabled ? mergeLivePoses(robots, live) : robots), [robots, live, enabled]);
}

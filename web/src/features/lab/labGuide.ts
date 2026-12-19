import { msg } from '@/shared/i18n'

/**
 * Plain-language guide per Lab fault (the catalogue's one-line descriptions were too terse to run a test from): what
 * really happens, what you do, what its parameters mean and what "ends after" means for it. Keys are English sentences
 * (translated in shared/i18n/vi/lab.ts); a scenario with no entry falls back to the catalogue description.
 */
export interface LabGuide {
  what: string
  how: string
  ends: string
  params?: Record<string, string>
}

export const LAB_GUIDE: Record<string, LabGuide> = {
  'IOT-01': {
    what: msg('The robot loses its network: the backend hears nothing from it (no telemetry, no command results) and it hears no command. It stops where it is, shows Offline, and its trip waits.'),
    how: msg('Choose a robot that is running a trip, then inject.'),
    ends: msg('On Repair, or when the time is up, the robot reconnects by itself. Back within 2 minutes, the trip carries on.'),
  },
  'IOT-02': {
    what: msg('The lidar driver on the robot is paused: /scan goes silent, Nav2 no longer sees obstacles and the robot usually stops.'),
    how: msg('Best on a robot that is driving a trip.'),
    ends: msg('When the time is up the lidar driver resumes and /scan comes back.'),
  },
  'IOT-03': {
    what: msg('The robot reports its clock offset_s seconds ahead of the real time (only the reported time: the robot’s real clock is not changed).'),
    how: msg('Choose a robot (running a trip is best), then inject.'),
    ends: msg('When the time is up the robot reports its real time again.'),
    params: { offset_s: msg('How many seconds the reported clock jumps ahead (45 = 45 s ahead).') },
  },
  'NAV-01': {
    what: msg('The robot’s next navigation goals are swapped for an unreachable point: Nav2 really aborts and the robot retries, several times in a row, as if it could not find a way.'),
    how: msg('Choose a robot that will receive a move soon (a running trip), then inject.'),
    ends: msg('When the time is up the goals not yet broken are dropped and navigation is normal again.'),
    params: { count: msg('How many navigation goals in a row are broken (4 = the next 4).') },
  },
  'NAV-02': {
    what: msg('The robot accepts its next move but never drives: it stands still as if stuck, while the backend thinks it is moving.'),
    how: msg('Inject before the robot gets its next move (a running trip); only that one move is frozen.'),
    ends: msg('When the time is up the frozen move is reported FAILED; the backend handles it like a real failed move and later moves run normally.'),
  },
  'MAP-01': {
    what: msg('The robot asks traffic for its plans with another map’s fingerprint, as if it ran a different map than the published one.'),
    how: msg('Choose a robot that is running a trip, then inject.'),
    ends: msg('When the time is up the robot sends its real map fingerprint again.'),
  },
  'TRA-01': {
    what: msg('The backend reserves a disc of the map as if an invisible robot stood there. A robot whose route goes through it waits in front of it.'),
    how: msg('Fill x and y with a point on a robot’s route (map metres), no robot needed. Start a trip that passes there.'),
    ends: msg('When the time is up the invisible robot is removed and the waiting robot drives on.'),
    params: {
      x: msg('X of the disc centre, in map metres (required).'),
      y: msg('Y of the disc centre, in map metres (required).'),
      r: msg('Radius of the disc in metres (0–1.5; 0.30 by default).'),
    },
  },
  'TRA-02': {
    what: msg('Two robots meet head-on in the same corridor. The Lab does not do it: you create two transport requests whose routes cross in opposite directions.'),
    how: msg('Inject first (it marks the start), then create the two requests at once.'),
    ends: msg('When the time is up only the recorded window closes; nothing changes on the robots.'),
  },
  'OPS-01': {
    what: msg('The backend is stopped and started again while a trip runs. You do it yourself.'),
    how: msg('Inject, then stop and start the backend while a robot is driving. The list on this page is kept in memory: it is empty after the restart.'),
    ends: msg('When the time is up only the recorded window closes.'),
  },
  'OPS-02': {
    what: msg('At a handover, staff scans another container’s label instead of the expected one. You do it yourself on the phone.'),
    how: msg('Inject, then at the next pick-up or unload scan a wrong container label.'),
    ends: msg('When the time is up only the recorded window closes.'),
  },
  'OPS-03': {
    what: msg('At a handover, nobody confirms for several minutes. You do it yourself: just do not press confirm.'),
    how: msg('Inject when a robot arrives at a handover, then wait without confirming.'),
    ends: msg('When the time is up only the recorded window closes: confirm the step yourself afterwards.'),
  },
  'PR-01': {
    what: msg('The robot breaks down: it stops dead, reports ROBOT_DRIVE_FAULT and its running move fails; the cargo stays on it.'),
    how: msg('Use the Robot breakdown panel above, or choose a robot here. Then follow the payload recovery.'),
    ends: msg('It lasts until you repair it (Stop), an hour at most; then the robot drives again.'),
  },
  'OPS-04': {
    what: msg('After the robot’s next command result, it sends the same command again 2 s later with the opposite result (for example SUCCEEDED after it was cancelled). The backend must ignore the late result.'),
    how: msg('Choose a robot that is running a trip, then inject; the next command it finishes triggers it, once.'),
    ends: msg('When the time is up nothing more is sent (if no command finished in time, nothing happened).'),
  },
}

/** What "Ends after (s)" means, for every fault. */
export const TTL_HINT = msg(
  'How long the fault lasts, from the moment you press Inject. When the time is up the Lab removes it by itself: the robot undoes its own fault, the backend removes what it added; for faults you do yourself it only closes the recorded window. Press Stop in the list below to end it earlier.',
)

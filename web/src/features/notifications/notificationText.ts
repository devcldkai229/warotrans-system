import type { AdminNotification } from '@/shared/api/contracts'
import { outcomeResult, problemLabel } from '@/features/operations/containerProblems'
import { failureTitle } from '@/features/jobs/failureCatalog'
import { msg, t, type TranslationValues } from '@/shared/i18n'
import { humanize } from '@/shared/lib/format'

/**
 * Notifications are stored with their English text (backend AdminNotificationProducer / IssueService). In Vietnamese
 * the web recognises the sentence the backend wrote, takes the values out of it (the robot, the Job, how long it has
 * waited …) and says it again in Vietnamese. A sentence it does not recognise (an old notification, or text a person
 * wrote, such as an issue's description) is shown as stored.
 *
 * The templates below are the backend's sentences with `{name}` where a value goes; each one has a Vietnamese entry in
 * `i18n/vi/notifications.ts`, which the coverage test checks.
 */
const TEMPLATES: string[] = [
  // Job
  msg('Job {job} failed'),
  msg('The job stopped and will not continue.'),
  msg('The job stopped and will not continue. Reason: {reason}.'),
  msg('Job {job} is paused'),
  msg('A step failed and the workflow waits for an operator to resume it.'),
  msg('A step failed and the workflow waits for an operator to resume it. Reason: {reason}.'),
  msg('Job {job} needs another robot'),
  msg('The robot could not finish the job; assign it to a different robot.'),
  msg('The robot could not finish the job; assign it to a different robot. Reason: {reason}.'),
  msg('Job {job} needs recovery'),
  msg('The job lost its robot and has to be recovered by an admin.'),
  msg('The job lost its robot and has to be recovered by an admin. Reason: {reason}.'),
  msg('Job {job} has not been started'),
  msg('It has been waiting {waited} for a robot. Run it on a robot from its job page.'),
  msg('Job {job} is waiting for a person'),
  msg('The step "{step}" needs someone to confirm it and has waited {waited}.'),
  // Robot
  msg('Robot {robot} went offline'),
  msg('No heartbeat from the robot. A job it was running may need to be reassigned.'),
  msg('Robot {robot} did not answer a command'),
  msg('The {command} command timed out waiting for the robot to acknowledge it.'),
  msg('Robot {robot} rejected a command'),
  msg('The {command} command was refused.'),
  msg('The {command} command was refused ({error}).'),
  msg('Robot {robot} battery is low'),
  msg('{percent}% left and the robot is not charging.'),
  msg('Robot {robot} is fully charged'),
  msg('Robot {robot} is still on the charger'),
  msg('Battery {percent}%. Unplug the charger, then confirm it on the robot page.'),
  msg('Unplug the charger, then confirm it on the robot page.'),
  msg('Robot {robot} reported an error'),
  msg('Error code: {code}.'),
  // Transport request
  msg('Transport request {request} failed'),
  msg('None of its {count} container(s) could be delivered.'),
  msg('Transport request {request} has failed containers'),
  msg('{failed} of {total} container(s) failed, {completed} delivered.'),
  msg('Transport request {request} was rejected'),
  msg('Transport request {request} was cancelled'),
  msg('Reason: {reason}'),
  msg('Cancelled request {request} still has cargo on a robot'),
  msg('{count} container(s) are on a robot. Unload them and cancel the Job, or resume it to deliver them.'),
  msg('The robot needs help transferring its cargo.'),
  msg('The robot needs help transferring its cargo. Reason: {reason}.'),
  // Context lines a robot / Job notification carries (one sentence per line, see backend NotificationContext)
  msg('Last position: at {place}.'),
  msg('Last position: {distance} m from {place}.'),
  msg('Last position: x {x}, y {y}.'),
  msg('Battery {percent}%.'),
  msg('It holds Job {job} ({status}).'),
  msg('Job {job}, step "{step}".'),
  msg('Target: {place}.'),
  msg('Robot {robot}.'),
  msg('The robot is offline.'),
  msg('The robot holds motion (stopped).'),
  msg('Check its power and Wi-Fi.'),
  msg('Check its power and Wi-Fi. If it does not come back, its Job needs recovery.'),
  msg('The robot may be overloaded or its Wi-Fi weak: check its connection and health.'),
  msg('Send it to the charger when it is free.'),
  msg('Open its Technical page for the health of its sensors and Nav2.'),
  // What a robot's refusal code means (NotificationContext.RejectMeaning)
  msg('The robot is busy with another command or a restart.'),
  msg('The robot had no such command running, so there was nothing to cancel.'),
  msg('The robot does not know where it is: localize it.'),
  msg("The robot's stop state did not allow it: stop or resume the robot first."),
  msg('The robot runs another map than the command: change its map.'),
  msg("The command arrived too late: check the robot's clock and Wi-Fi."),
  msg('Navigation (Nav2) is not running on the robot: restart Nav2 or the stack.'),
  msg('The robot is not set up for this action (run the install script on the robot).'),
  msg("The robot's software does not support this command: update the robot."),
  msg('The command was meant for another robot.'),
  msg('The command belongs to another Job than the robot is running.'),
  msg('Traffic control did not allow the move: the robot waits for its path to clear.'),
  msg('The command was malformed: report this to the developers.'),
  // A package held at the quality inspection (InspectionNotificationProducer)
  msg('{box} failed the quality inspection'),
  msg('Problem: {problems}.'),
  msg('It is held at {place} (request {request}).'),
  msg('Deal with the goods there and file the report with photos.'),
  msg('Note: {note}'),
  msg('Approve the inspection report of {box}'),
  msg('The report says {disposition}: the goods leave the stock (request {request}).'),
  msg('Approve it or send it back.'),
  msg('The inspection report of {box} was sent back'),
  msg('Look at the goods again at {place} and file a new report.'),
  msg('{box} may leave the inspection'),
  msg('The report was accepted. Carry it to a shelf or ask for a robot at {place}.'),
  msg('{box} still waits at the inspection'),
  msg('The robot trip ended before it was loaded. Carry it to a shelf or ask for a robot again.'),
  msg('{box} has waited long at the inspection'),
  msg('It has been at {place} for {minutes} min with nobody moving it on (request {request}).'),
  // Issue (the content of these is what the person wrote, so it is left alone)
  msg('Issue {issue} reported ({severity})'),
  msg('Issue {issue} was assigned to you'),
  msg('Issue {issue} you reported was resolved'),
]

/** How long something has waited, as the backend words it ("12 min", "3 h 05 min", "8 days"). */
const DURATIONS: string[] = [msg('{minutes} min'), msg('{hours} h {minutes} min'), msg('{days} days')]

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Values that are always a number match digits only, so "3 h 05 min" is never read as "{minutes} min". */
const NUMBERS = new Set(['minutes', 'hours', 'days', 'count', 'failed', 'total', 'completed', 'percent'])

/** `Job {job} failed` → /^Job (?<job>.+?) failed$/ */
function compile(template: string) {
  const pattern = escapeRegExp(template).replace(
    /\\\{(\w+)\\\}/g,
    (_, name: string) => `(?<${name}>${NUMBERS.has(name) ? '\\d+' : '.+?'})`,
  )
  return { template, regex: new RegExp(`^${pattern}$`) }
}

const COMPILED = TEMPLATES.map(compile)
const COMPILED_DURATIONS = DURATIONS.map(compile)

function recognise(text: string, compiled: ReturnType<typeof compile>[]) {
  for (const { template, regex } of compiled) {
    const match = regex.exec(text)
    // A sentence with no value in it has no named groups at all, but it still matches.
    if (match) return { template, values: { ...match.groups } as TranslationValues }
  }
  return null
}

/** A notification is one sentence per line (robot and Job context lines); each line is translated on its own. */
function localize(text: string): string {
  return text.includes('\n') ? text.split('\n').map(localizeLine).join('\n') : localizeLine(text)
}

function localizeLine(text: string): string {
  const found = recognise(text, COMPILED)
  if (!found) return text
  const { template, values } = found
  if (typeof values.waited === 'string') values.waited = localizeDuration(values.waited)
  if (typeof values.severity === 'string') values.severity = humanize(values.severity)
  if (template === 'It holds Job {job} ({status}).' && typeof values.status === 'string') values.status = humanize(values.status)
  // A Job's failure reason is a machine code; say what it means (an operator's typed reason is left alone).
  if (template.endsWith(' Reason: {reason}.') && typeof values.reason === 'string') values.reason = failureTitle(values.reason)
  if (typeof values.problems === 'string') values.problems = values.problems.split(', ').map(problemLabel).join(', ')
  if (typeof values.disposition === 'string') values.disposition = outcomeResult(values.disposition) ?? values.disposition
  return t(template, values)
}

function localizeDuration(text: string): string {
  const found = recognise(text, COMPILED_DURATIONS)
  return found ? t(found.template, found.values) : text
}

/** The title and content of a notification in the interface language (what is not recognised is returned as stored). */
export function localizedNotificationText(notification: Pick<AdminNotification, 'title' | 'content'>) {
  return { title: localize(notification.title), content: localize(notification.content) }
}

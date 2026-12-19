import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/shared/api/client'
import { BREAKDOWN_SCENARIO, labApi, type LabInjection, type LabScenario } from '@/shared/api/lab'
import { t } from '@/shared/i18n'
import { formatDateTimeFull } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { StatusBadge } from '@/shared/ui/StatusBadge'

/**
 * What "Break down" picks from, at random: robot faults that really stop the robot's work and that Repair undoes at once
 * (the clear message reaches the robot). Not IOT-01 (a lost network is no breakdown: it has its own section) nor IOT-02
 * (a robot without lidar could still drive on a stale costmap).
 */
const BREAKDOWN_POOL = [BREAKDOWN_SCENARIO, 'NAV-02', 'MAP-01']

/**
 * Faults that look like a software defect, for the AI -> developer -> Jira demo. Both only touch the robot's next commands
 * and end on Repair; on the real robots (lab 2026-12-05) the AI named a DEVELOPER owner for both.
 */
const DEVELOPER_FAULTS = ['NAV-01', 'OPS-04']

/** The robot loses its network. The robot still hears the Lab's own topic, so Repair works while it shows Offline. */
const NETWORK_SCENARIO = 'IOT-01'

const DEVELOPER_EFFECT: Record<string, string> = {
  'NAV-01': 'Navigation keeps aborting: its next 4 moves are sent to an unreachable goal and fail. The AI should find NAV_ABORT_LOOP with no hardware, obstacle or link cause: a navigation software fault.',
  'OPS-04': 'Stale command result: 2 s after its next command result, the robot reports the same command again with the opposite outcome. The AI should find STALE_COMMAND_RESULT: a gateway software fault.',
}

/** What each fault of the pool does to the robot, shown beside it. */
const BREAKDOWN_EFFECT: Record<string, string> = {
  [BREAKDOWN_SCENARIO]: 'Drive broken: it stops dead, its move fails with ROBOT_DRIVE_FAULT, every new move is refused.',
  'NAV-02': 'Move frozen: it accepts the next move but never drives (MOVE_STUCK); Repair fails that move.',
  'MAP-01': 'Wrong map: it proposes its plans with another map fingerprint, traffic refuses them (MAP_FINGERPRINT_MISMATCH).',
}

const pick = <T,>(items: T[]): T => items[Math.floor(Math.random() * items.length)]

const message = (error: unknown) => (error instanceof ApiError || error instanceof Error ? error.message : String(error))

/**
 * Fault Injection Lab: its own page at /lab, Admin or Technician only (test benches only: the Host maps /api/lab only with
 * Lab:Enabled). On top, a robot breakdown (a random fault of BREAKDOWN_POOL) per robot, undone with one click, for payload recovery demos on the
 * simulated or real robots (a real robot's gateway needs LAB_ENABLED=true); below, every injection. No timer to choose: a breakdown lasts until Repair
 * (the robot keeps a one-hour safety limit of its own in case the Host forgets it).
 */
export function LabPage() {
  const qc = useQueryClient()
  const scenarios = useQuery({ queryKey: ['lab', 'scenarios'], queryFn: labApi.scenarios, staleTime: Infinity, retry: false })
  const injections = useQuery({ queryKey: ['lab', 'injections'], queryFn: labApi.injections, refetchInterval: 3_000, enabled: scenarios.isSuccess })
  const robots = useQuery({ queryKey: ['lab', 'robots'], queryFn: labApi.robots, refetchInterval: 3_000, enabled: scenarios.isSuccess })
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['lab', 'injections'] })
    void qc.invalidateQueries({ queryKey: ['lab', 'robots'] })
  }

  if (scenarios.isError) {
    return (
      <Frame>
        <p className="rounded-md bg-amber-soft px-4 py-3 text-sm text-amber-ink">
          {scenarios.error instanceof ApiError && scenarios.error.status === 404
            ? t('The Fault Injection Lab is off on this backend (Lab:Enabled). The home simulation stack turns it on.')
            : message(scenarios.error)}
        </p>
      </Frame>
    )
  }

  return (
    <Frame>
      <Breakdowns scenarios={scenarios.data ?? []} robots={robots.data ?? []} injections={injections.data ?? []} onChange={refresh} />
      <NetworkLoss scenarios={scenarios.data ?? []} robots={robots.data ?? []} injections={injections.data ?? []} onChange={refresh} />
      <DeveloperFaults scenarios={scenarios.data ?? []} robots={robots.data ?? []} injections={injections.data ?? []} onChange={refresh} />
      <Injections injections={injections.data ?? []} onChange={refresh} />
    </Frame>
  )
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full overflow-auto bg-background">
      <div className="mx-auto grid max-w-[1100px] gap-5 px-6 py-8">
        <header>
          <h1 className="text-2xl font-semibold">🧪 {t('Fault Injection Lab')}</h1>
          <p className="mt-1 text-sm text-ink-2">
            {t('Test benches only (Admin or Technician). Break a robot down to run the payload recovery; Repair makes it drive again.')}
          </p>
        </header>
        {children}
      </div>
    </div>
  )
}

/** PR-01 per robot: break it down (simulated or real robots) and repair it again, for the payload recovery flow. */
function Breakdowns({ scenarios, robots, injections, onChange }: {
  scenarios: LabScenario[]
  robots: Awaited<ReturnType<typeof labApi.robots>>
  injections: LabInjection[]
  onChange: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const active = (code: string) => injections.find((i) => BREAKDOWN_POOL.includes(i.scenarioId) && i.status === 'ACTIVE' && i.robotCode === code)
  const pool = scenarios.filter((s) => BREAKDOWN_POOL.includes(s.id))
  const run = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => setError(null),
    onError: (e) => setError(message(e)),
    onSettled: onChange,
  })
  const breakDown = (codes: string[]) => () =>
    Promise.all(codes.filter((code) => !active(code)).map((code) => {
      // One fault of the pool at random, for as long as the robot allows: it lasts until Repair.
      const fault = pick(pool)
      return labApi.inject({ scenarioId: fault.id, robotCode: code, ttlSeconds: fault.maxTtlSeconds ?? fault.defaultTtlSeconds })
    }))
  // Broken down on the robot but unknown to this backend (it was restarted: injections are kept in memory, the robot keeps
  // its fault up to an hour): a new breakdown replaces the robot's one and is stopped at once (2026-12-04).
  const orphaned = (code: string) => !active(code) && robots.find((r) => r.code === code)?.errorCode === 'ROBOT_DRIVE_FAULT'
  const repair = (codes: string[]) => () =>
    Promise.all(codes.map(async (code) => {
      const known = active(code)
      if (known) return labApi.stop(known.id)
      if (!orphaned(code)) return undefined
      const replaced = await labApi.inject({ scenarioId: BREAKDOWN_SCENARIO, robotCode: code, ttlSeconds: 30 })
      return labApi.stop(replaced.id)
    }))
  const all = robots.map((r) => r.code)

  return (
    <section className="rounded-md border border-red/30 bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">💥 {t('Robot breakdown')}</h2>
        <span className="text-xs text-muted">PR-01</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="danger" disabled={run.isPending || pool.length === 0 || all.every((c) => active(c))} onClick={() => run.mutate(breakDown(all))}>
            {t('Break all robots')}
          </Button>
          <Button size="sm" variant="surface" disabled={run.isPending || !all.some((c) => active(c) || orphaned(c))} onClick={() => run.mutate(repair(all))}>
            {t('Repair all robots')}
          </Button>
        </div>
      </div>
      <p className="mt-1 text-xs text-ink-2">
        {t('Break down gives the robot one of these faults at random; its cargo stays on it. Then follow the payload recovery (or report it works again). Repair undoes the fault and the robot works again. Real robots react too (their gateway runs with LAB_ENABLED=true).')}
      </p>
      <ul className="mt-1 list-disc pl-5 text-xs text-ink-2">
        {BREAKDOWN_POOL.map((id) => <li key={id}><b>{id}</b> · {t(BREAKDOWN_EFFECT[id])}</li>)}
      </ul>
      <table className="mt-3 w-full text-sm">
        <thead className="text-left text-xs text-ink-2">
          <tr>
            <th className="py-1.5">{t('Robot')}</th>
            <th className="py-1.5">{t('State')}</th>
            <th className="py-1.5">{t('Fault')}</th>
            <th className="py-1.5">{t('Broken since')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {robots.map((r) => {
            const broken = active(r.code)
            return (
              <tr key={r.code} className="border-t border-outline-soft">
                <td className="py-2"><b>{r.code}</b> <span className="text-xs text-muted">{r.name}</span></td>
                <td className="py-2">
                  <StatusBadge tone={!r.isOnline ? 'grey' : broken || r.errorCode ? 'red' : 'green'} withDot>
                    {!r.isOnline ? t('Offline') : r.status}
                  </StatusBadge>
                  {r.errorCode ? <span className="ml-2 font-mono text-xs text-red-ink">{r.errorCode}</span> : null}
                </td>
                <td className="py-2 text-xs">
                  {broken ? <><b className="font-mono">{broken.scenarioId}</b> · {t(broken.title)}</> : orphaned(r.code) ? <b className="font-mono">{BREAKDOWN_SCENARIO}</b> : '—'}
                </td>
                <td className="py-2 text-xs text-muted">{broken ? formatDateTimeFull(broken.injectedAt) : '—'}</td>
                <td className="py-2 text-right">
                  {broken || orphaned(r.code) ? (
                    <Button size="sm" variant="primary" disabled={run.isPending} onClick={() => run.mutate(repair([r.code]))}>🔧 {t('Repair')}</Button>
                  ) : (
                    <Button size="sm" variant="danger" disabled={run.isPending || !r.isOnline} onClick={() => run.mutate(breakDown([r.code]))}>💥 {t('Break down')}</Button>
                  )}
                </td>
              </tr>
            )
          })}
          {robots.length === 0 ? <tr><td colSpan={5} className="py-3 text-ink-2">{t('No robot yet.')}</td></tr> : null}
        </tbody>
      </table>
      {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

/** IOT-01 per robot: take its network away while it works, give it back, and see whether its trip goes on. */
function NetworkLoss({ scenarios, robots, injections, onChange }: {
  scenarios: LabScenario[]
  robots: Awaited<ReturnType<typeof labApi.robots>>
  injections: LabInjection[]
  onChange: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const run = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => setError(null),
    onError: (e) => setError(message(e)),
    onSettled: onChange,
  })
  const scenario = scenarios.find((s) => s.id === NETWORK_SCENARIO)
  const cut = (code: string) => injections.find((i) => i.scenarioId === NETWORK_SCENARIO && i.status === 'ACTIVE' && i.robotCode === code)

  return (
    <section className="rounded-md border border-amber/40 bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">📡 {t('Robot loses its network')}</h2>
        <span className="text-xs text-muted">{NETWORK_SCENARIO}</span>
      </div>
      <p className="mt-1 text-xs text-ink-2">
        {t('Press it while the robot is driving a trip. The robot stops, shows Offline, and the trip waits. Repair gives the network back; after 15 minutes it comes back by itself.')}
      </p>
      <ul className="mt-1 list-disc pl-5 text-xs text-ink-2">
        <li>{t('Repaired within 2 minutes, containers on the robot: the same robot carries on with the trip.')}</li>
        <li>{t('Nothing on the robot yet: the trip goes back to the queue at once and the next free robot takes it (the same one if no other is free).')}</li>
        <li>{t('Longer than 2 minutes with containers on the robot: a payload recovery opens and a person decides.')}</li>
      </ul>
      <table className="mt-3 w-full text-sm">
        <thead className="text-left text-xs text-ink-2">
          <tr>
            <th className="py-1.5">{t('Robot')}</th>
            <th className="py-1.5">{t('State')}</th>
            <th className="py-1.5">{t('No network since')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {robots.map((r) => {
            const off = cut(r.code)
            return (
              <tr key={r.code} className="border-t border-outline-soft">
                <td className="py-2"><b>{r.code}</b> <span className="text-xs text-muted">{r.name}</span></td>
                <td className="py-2">
                  <StatusBadge tone={r.isOnline ? 'green' : 'grey'} withDot>{r.isOnline ? r.status : t('Offline')}</StatusBadge>
                </td>
                <td className="py-2 text-xs text-muted">{off ? formatDateTimeFull(off.injectedAt) : '—'}</td>
                <td className="py-2 text-right">
                  {off ? (
                    <Button size="sm" variant="primary" disabled={run.isPending} onClick={() => run.mutate(() => labApi.stop(off.id))}>🔧 {t('Repair')}</Button>
                  ) : (
                    <Button size="sm" variant="danger" disabled={run.isPending || !r.isOnline || !scenario}
                      onClick={() => run.mutate(() => labApi.inject({ scenarioId: NETWORK_SCENARIO, robotCode: r.code, ttlSeconds: scenario?.maxTtlSeconds ?? 900 }))}>
                      📡 {t('Cut the network')}
                    </Button>
                  )}
                </td>
              </tr>
            )
          })}
          {robots.length === 0 ? <tr><td colSpan={4} className="py-3 text-ink-2">{t('No robot yet.')}</td></tr> : null}
        </tbody>
      </table>
      {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

/**
 * Software-defect faults per robot (NAV-01, OPS-04): inject, run a trip, let the AI investigate; an incident it gives to a
 * DEVELOPER can become a Jira ticket from its IssueReport (a person asks for it and approves it). Repair ends the fault.
 */
function DeveloperFaults({ scenarios, robots, injections, onChange }: {
  scenarios: LabScenario[]
  robots: Awaited<ReturnType<typeof labApi.robots>>
  injections: LabInjection[]
  onChange: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const active = (code: string, id: string) =>
    injections.find((i) => i.scenarioId === id && i.status === 'ACTIVE' && i.robotCode === code)
  const run = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => setError(null),
    onError: (e) => setError(message(e)),
    onSettled: onChange,
  })
  const faults = DEVELOPER_FAULTS.map((id) => scenarios.find((s) => s.id === id)).filter((s): s is LabScenario => Boolean(s))

  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">🐞 {t('Software faults (developer, Jira)')}</h2>
      </div>
      <p className="mt-1 text-xs text-ink-2">
        {t('Inject one, then run a trip on that robot. Open the incident in AI investigation: the AI should name a DEVELOPER owner; create the IssueReport, then send it to Jira. Repair ends the fault.')}
      </p>
      <ul className="mt-1 list-disc pl-5 text-xs text-ink-2">
        {faults.map((f) => <li key={f.id}><b>{f.id}</b> · {t(DEVELOPER_EFFECT[f.id])}</li>)}
      </ul>
      <table className="mt-3 w-full text-sm">
        <thead className="text-left text-xs text-ink-2">
          <tr>
            <th className="py-1.5">{t('Robot')}</th>
            {faults.map((f) => <th key={f.id} className="py-1.5">{`${f.id} · ${t(f.title)}`}</th>)}
          </tr>
        </thead>
        <tbody>
          {robots.map((r) => (
            <tr key={r.code} className="border-t border-outline-soft">
              <td className="py-2"><b>{r.code}</b> <span className="text-xs text-muted">{r.isOnline ? '' : t('Offline')}</span></td>
              {faults.map((f) => {
                const on = active(r.code, f.id)
                return (
                  <td key={f.id} className="py-2">
                    {on ? (
                      <Button size="sm" variant="primary" disabled={run.isPending} onClick={() => run.mutate(() => labApi.stop(on.id))}>
                        🔧 {t('Repair')}
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" disabled={run.isPending || !r.isOnline}
                        onClick={() => run.mutate(() => labApi.inject({ scenarioId: f.id, robotCode: r.code, ttlSeconds: f.maxTtlSeconds ?? f.defaultTtlSeconds }))}>
                        🐞 {t('Inject')}
                      </Button>
                    )}
                    {on ? <span className="ml-2 text-xs text-muted">{formatDateTimeFull(on.injectedAt)}</span> : null}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

function Injections({ injections, onChange }: { injections: LabInjection[]; onChange: () => void }) {
  const stop = useMutation({ mutationFn: (ids: string[]) => Promise.all(ids.map((id) => labApi.stop(id))), onSettled: onChange })
  const active = injections.filter((i) => i.status === 'ACTIVE').map((i) => i.id)
  return (
    <section className="rounded-md border border-outline bg-surface">
      <div className="flex items-center border-b border-outline px-4 py-2">
        <h2 className="text-sm font-semibold">{t('Injections')}</h2>
        {active.length > 0 ? (
          <Button className="ml-auto" size="sm" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate(active)}>
            {t('Stop every active fault')}
          </Button>
        ) : null}
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-ink-2">
          <tr>
            <th className="px-4 py-2">{t('Fault')}</th>
            <th className="px-4 py-2">{t('Robot')}</th>
            <th className="px-4 py-2">{t('Injected')}</th>
            <th className="px-4 py-2">{t('Ended')}</th>
            <th className="px-4 py-2">{t('Status')}</th>
            <th className="px-4 py-2" />
          </tr>
        </thead>
        <tbody>
          {injections.map((i) => (
            <tr key={i.id} className="border-t border-outline">
              <td className="px-4 py-2">{`${i.scenarioId} · ${i.title}`}</td>
              <td className="px-4 py-2">{i.robotCode ?? '—'}</td>
              <td className="px-4 py-2">{formatDateTimeFull(i.injectedAt)}</td>
              <td className="px-4 py-2">{i.clearedAt ? formatDateTimeFull(i.clearedAt) : '—'}</td>
              <td className="px-4 py-2">
                <StatusBadge tone={i.status === 'ACTIVE' ? 'amber' : i.status === 'FAILED' ? 'red' : 'grey'}>{i.status}</StatusBadge>
                {i.detail ? <span className="ml-2 text-xs text-red-ink">{i.detail}</span> : null}
              </td>
              <td className="px-4 py-2 text-right">
                {i.status === 'ACTIVE' ? (
                  <Button size="sm" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate([i.id])}>{t('Stop')}</Button>
                ) : null}
              </td>
            </tr>
          ))}
          {injections.length === 0 ? <tr><td className="px-4 py-3 text-ink-2" colSpan={6}>{t('Nothing injected yet.')}</td></tr> : null}
        </tbody>
      </table>
    </section>
  )
}

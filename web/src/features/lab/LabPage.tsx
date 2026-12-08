import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/shared/api/client'
import { BREAKDOWN_SCENARIO, labApi, type LabInjection, type LabScenario } from '@/shared/api/lab'
import { t } from '@/shared/i18n'
import { formatDateTimeFull } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { LAB_GUIDE, TTL_HINT } from './labGuide'

const EXECUTOR_HINT: Record<string, string> = {
  ROBOT: 'The robot does it (its gateway must run with LAB_ENABLED); it ends by itself after the TTL.',
  HOST: 'The backend does it.',
  OPERATOR: 'You do it (scan the wrong label, do not confirm, restart the backend); the Lab only records when.',
}

/** Robot select value meaning "one injection on each robot". */
const EVERY_ROBOT = '*'

const message = (error: unknown) => (error instanceof ApiError || error instanceof Error ? error.message : String(error))

/**
 * Fault Injection Lab: its own page at /lab, Admin or Technician only (test benches only: the Host maps /api/lab only with
 * Lab:Enabled). On top, a robot breakdown (PR-01) per robot, undone with one click, for payload recovery demos on the
 * simulated or real robots (a real robot's gateway needs LAB_ENABLED=true); below, any fault of the catalogue and every injection.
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
      <Breakdowns robots={robots.data ?? []} injections={injections.data ?? []} onChange={refresh} />
      <AnyFault scenarios={scenarios.data ?? []} robots={robots.data ?? []} onChange={refresh} />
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
            {t('Test benches only (Admin or Technician). Every fault can be undone: stop it, or it ends by itself after its time.')}
          </p>
        </header>
        {children}
      </div>
    </div>
  )
}

/** PR-01 per robot: break it down (simulated or real robots) and repair it again, for the payload recovery flow. */
function Breakdowns({ robots, injections, onChange }: {
  robots: Awaited<ReturnType<typeof labApi.robots>>
  injections: LabInjection[]
  onChange: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const active = (code: string) => injections.find((i) => i.scenarioId === BREAKDOWN_SCENARIO && i.status === 'ACTIVE' && i.robotCode === code)
  const run = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => setError(null),
    onError: (e) => setError(message(e)),
    onSettled: onChange,
  })
  const breakDown = (codes: string[]) => () =>
    Promise.all(codes.filter((code) => !active(code)).map((code) => labApi.inject({ scenarioId: BREAKDOWN_SCENARIO, robotCode: code })))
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
          <Button size="sm" variant="danger" disabled={run.isPending || all.every((c) => active(c))} onClick={() => run.mutate(breakDown(all))}>
            {t('Break all robots')}
          </Button>
          <Button size="sm" variant="surface" disabled={run.isPending || !all.some((c) => active(c) || orphaned(c))} onClick={() => run.mutate(repair(all))}>
            {t('Repair all robots')}
          </Button>
        </div>
      </div>
      <p className="mt-1 text-xs text-ink-2">
        {t('The robot stops dead, reports ROBOT_DRIVE_FAULT and its running move fails; its cargo stays on it. Then follow the payload recovery (or report it works again). Repair: it drives again. Real robots react too (their gateway runs with LAB_ENABLED=true): the motors are held, the robot can still be pushed by hand. It lasts an hour at most.')}
      </p>
      <table className="mt-3 w-full text-sm">
        <thead className="text-left text-xs text-ink-2">
          <tr>
            <th className="py-1.5">{t('Robot')}</th>
            <th className="py-1.5">{t('State')}</th>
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
          {robots.length === 0 ? <tr><td colSpan={4} className="py-3 text-ink-2">{t('No robot yet.')}</td></tr> : null}
        </tbody>
      </table>
      {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

/** Any fault of the catalogue, on one robot or on each of them. */
function AnyFault({ scenarios, robots, onChange }: {
  scenarios: LabScenario[]
  robots: Awaited<ReturnType<typeof labApi.robots>>
  onChange: () => void
}) {
  const [scenarioId, setScenarioId] = useState('')
  const [robotCode, setRobotCode] = useState('')
  const [ttl, setTtl] = useState('')
  const [params, setParams] = useState<Record<string, string>>({})
  const scenario = useMemo(() => scenarios.find((s) => s.id === scenarioId), [scenarios, scenarioId])
  const guide = scenario ? LAB_GUIDE[scenario.id] : undefined
  const choose = (id: string) => {
    const next = scenarios.find((s) => s.id === id)
    setScenarioId(id)
    setParams({ ...(next?.defaultParameters ?? {}) })
    setTtl(next ? String(next.defaultTtlSeconds) : '')
  }
  const inject = useMutation({
    mutationFn: () => {
      const codes = robotCode === EVERY_ROBOT ? robots.map((r) => r.code) : [robotCode || null]
      return Promise.all(codes.map((code) => labApi.inject({
        scenarioId, robotCode: code, ttlSeconds: ttl ? Number(ttl) : null, parameters: params,
      })))
    },
    onSettled: onChange,
  })

  return (
    <section className="grid gap-3 rounded-md border border-outline bg-surface p-4 md:grid-cols-3">
      <h2 className="font-semibold md:col-span-3">{t('Any fault')}</h2>
      <label className="grid gap-1 text-sm">
        {t('Fault')}
        <select className={controlClass()} value={scenarioId} onChange={(e) => choose(e.target.value)}>
          <option value="">{t('Choose a fault…')}</option>
          {scenarios.map((s) => <option key={s.id} value={s.id}>{`${s.id} · ${s.title}`}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        {t('Robot')}
        <select className={controlClass()} value={robotCode} onChange={(e) => setRobotCode(e.target.value)}>
          <option value="">{scenario?.executor === 'ROBOT' ? t('Choose a robot…') : t('No robot chosen')}</option>
          {scenario?.executor === 'ROBOT' && robots.length > 1 ? <option value={EVERY_ROBOT}>{t('Every robot (one fault each)')}</option> : null}
          {robots.map((r) => <option key={r.code} value={r.code}>{`${r.code} · ${r.name}`}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        {t('Ends after (s)')}
        <input className={controlClass()} inputMode="numeric" value={ttl} onChange={(e) => setTtl(e.target.value)} />
      </label>
      <p className="text-xs text-ink-2 md:col-span-3">
        ⏱ {t(TTL_HINT)}
        {scenario ? ` ${t('Default {default} s, from 1 to {max} s.', { default: scenario.defaultTtlSeconds, max: scenario.maxTtlSeconds ?? 900 })}` : ''}
      </p>
      {scenario ? (
        <div className="grid gap-2 rounded-md bg-background p-3 text-sm md:col-span-3">
          <p className="font-semibold">{`${scenario.id} · ${t(scenario.title)}`}</p>
          {guide ? (
            <dl className="grid gap-1.5 sm:grid-cols-[9rem_1fr]">
              <dt className="text-ink-2">{t('What happens')}</dt>
              <dd>{t(guide.what)}</dd>
              <dt className="text-ink-2">{t('Who does it')}</dt>
              <dd>{t(EXECUTOR_HINT[scenario.executor] ?? scenario.executor)}</dd>
              <dt className="text-ink-2">{t('How to run it')}</dt>
              <dd>{t(guide.how)}</dd>
              <dt className="text-ink-2">{t('When the time is up')}</dt>
              <dd>{t(guide.ends)}</dd>
              {scenario.expected.length > 0 ? (
                <>
                  <dt className="text-ink-2">{t('The AI should find')}</dt>
                  <dd className="font-mono text-xs">{scenario.expected.join(', ')}</dd>
                </>
              ) : null}
            </dl>
          ) : (
            <>
              <p>{scenario.description}</p>
              <p className="text-xs text-ink-2">{t(EXECUTOR_HINT[scenario.executor] ?? scenario.executor)}</p>
            </>
          )}
          {Object.keys(params).map((k) => (
            <label key={k} className="grid gap-1">
              <span>
                <span className="font-mono">{k}</span>
                {guide?.params?.[k] ? <span className="text-xs text-ink-2"> · {t(guide.params[k])}</span> : null}
              </span>
              <input className={controlClass()} value={params[k]} onChange={(e) => setParams({ ...params, [k]: e.target.value })} />
            </label>
          ))}
        </div>
      ) : null}
      <div className="flex items-center justify-end gap-2 md:col-span-3">
        {inject.error ? <span className="text-xs text-red-ink">{message(inject.error)}</span> : null}
        <Button variant="primary" disabled={!scenarioId || inject.isPending} onClick={() => inject.mutate()}>
          {inject.isPending ? t('Injecting…') : t('Inject')}
        </Button>
      </div>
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
            <th className="px-4 py-2">{t('Ends')}</th>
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
              <td className="px-4 py-2">{formatDateTimeFull(i.clearedAt ?? i.expiresAt)}</td>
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

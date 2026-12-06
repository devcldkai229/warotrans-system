import type { ReactNode } from 'react'
import type { AuditLogEntry } from '@/shared/api/operations'
import { formatIsoDateTime } from '@/shared/lib/format'
import { Modal } from '@/shared/ui/Dialog'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import type { Tone } from '@/shared/ui/statusTones'
import { t } from '@/shared/i18n'
import { auditFieldChanges } from './auditChanges'

/** The request the action came with: shown together as one line ("POST 200 /api/…"), not as loose context keys. */
const REQUEST_KEYS = new Set(['method', 'path', 'status'])

/** Readable value: strings as they are, objects and arrays as indented JSON. */
function valueText(value: unknown): string {
  if (value === undefined || value === null) return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

function statusTone(status: unknown): Tone {
  const code = Number(status)
  if (!Number.isFinite(code)) return 'grey'
  if (code >= 500) return 'red'
  if (code >= 400) return 'amber'
  return 'green'
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-xs font-medium tracking-wide text-muted uppercase">{title}</h3>
      {children}
    </section>
  )
}

/** One fact of the summary card: small label above, value below. */
function Fact({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 min-w-0 text-sm break-words text-ink">{children}</dd>
    </div>
  )
}

function Code({ children }: { children: ReactNode }) {
  return <span className="font-mono text-xs break-all text-ink-2 select-all">{children}</span>
}

function Value({ value, missing, tone }: { value: unknown; missing: boolean; tone: 'before' | 'after' }) {
  if (missing) return <span className="text-xs text-muted">—</span>
  return (
    <pre
      className={
        'm-0 max-h-48 overflow-auto rounded-sm px-2 py-1 font-mono text-xs leading-5 break-all whitespace-pre-wrap ' +
        (tone === 'before' ? 'bg-red-soft/50 text-ink' : 'bg-green-soft/60 text-ink')
      }
    >
      {valueText(value)}
    </pre>
  )
}

/** Everything one audit entry recorded: who did it to which record, what changed, and the request it came with. */
export function AuditEntryDetail({ entry, onClose }: { entry: AuditLogEntry; onClose: () => void }) {
  const fields = auditFieldChanges(entry)
  const context = entry.context ?? {}
  const request = { method: context.method, path: context.path, status: context.status }
  const hasRequest = request.method !== undefined || request.path !== undefined || request.status !== undefined
  const otherContext = Object.entries(context).filter(([key]) => !REQUEST_KEYS.has(key))

  return (
    <Modal title={entry.action} subtitle={formatIsoDateTime(entry.occurredAt)} onClose={onClose} width="w-[min(860px,calc(100vw-32px))]">
      <div className="max-h-[72vh] space-y-6 overflow-auto px-6 pt-5 pb-6">
        {/* Who did it, to which record, and why. */}
        <dl className="grid grid-cols-1 gap-x-8 gap-y-4 rounded-md border border-outline-soft bg-container/60 p-4 sm:grid-cols-2">
          <Fact label={t('Who')}>
            <span className="font-medium">{entry.actorUsername ?? t('system')}</span>
            {entry.actorRole ? (
              <StatusBadge tone="blue" className="ml-2 align-middle">
                {entry.actorRole}
              </StatusBadge>
            ) : null}
          </Fact>
          <Fact label={t('Entity')}>
            <span className="font-medium">{entry.entityType}</span>
            {entry.entityId ? (
              <div className="mt-0.5">
                <Code>{entry.entityId}</Code>
              </div>
            ) : null}
          </Fact>
          {entry.reason ? (
            <Fact label={t('Reason')} wide>
              {entry.reason}
            </Fact>
          ) : null}
        </dl>

        <Section title={t('Change')}>
          {fields.length === 0 ? (
            <p className="rounded-md border border-dashed border-outline-soft px-4 py-3 text-sm text-muted">
              {t('No field was recorded for this action.')}
            </p>
          ) : (
            <div className="overflow-hidden rounded-md border border-outline-soft">
              <table className="w-full table-fixed text-left">
                <thead className="bg-container text-xs text-muted">
                  <tr>
                    <th className="w-[24%] px-3 py-2 font-normal">{t('Field')}</th>
                    <th className="px-3 py-2 font-normal">{t('Before')}</th>
                    <th className="px-3 py-2 font-normal">{t('After')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-soft">
                  {fields.map((field) => (
                    <tr key={field.key} className="align-top">
                      <td className="px-3 py-2.5 font-mono text-xs break-all text-ink-2">{field.key}</td>
                      <td className="px-3 py-2">
                        <Value value={field.before} missing={!field.hasBefore || field.before === undefined} tone="before" />
                      </td>
                      <td className="px-3 py-2">
                        <Value value={field.after} missing={!field.hasAfter || field.after === undefined} tone="after" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {hasRequest || entry.correlationId || entry.sourceIp || otherContext.length > 0 ? (
          <Section title={t('HTTP request')}>
            <div className="space-y-3 rounded-md border border-outline-soft p-4">
              {hasRequest ? (
                <div className="flex flex-wrap items-start gap-2">
                  {request.method !== undefined ? <StatusBadge tone="grey">{String(request.method)}</StatusBadge> : null}
                  {request.status !== undefined ? <StatusBadge tone={statusTone(request.status)}>{String(request.status)}</StatusBadge> : null}
                  {request.path !== undefined ? (
                    <span className="min-w-0 flex-1 pt-0.5">
                      <Code>{String(request.path)}</Code>
                    </span>
                  ) : null}
                </div>
              ) : null}
              {entry.correlationId || entry.sourceIp ? (
                <dl className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
                  {entry.correlationId ? (
                    <Fact label={t('Correlation')}>
                      <Code>{entry.correlationId}</Code>
                    </Fact>
                  ) : null}
                  {entry.sourceIp ? (
                    <Fact label={t('Source IP')}>
                      <Code>{entry.sourceIp}</Code>
                    </Fact>
                  ) : null}
                </dl>
              ) : null}
              {otherContext.length > 0 ? (
                <dl className="grid grid-cols-1 gap-x-8 gap-y-3 border-t border-outline-soft pt-3 sm:grid-cols-2">
                  {otherContext.map(([key, value]) => (
                    <Fact key={key} label={key} wide={typeof value === 'object' && value !== null}>
                      {typeof value === 'object' && value !== null ? (
                        <pre className="m-0 max-h-48 overflow-auto font-mono text-xs leading-5 break-all whitespace-pre-wrap text-ink-2">
                          {valueText(value)}
                        </pre>
                      ) : (
                        <Code>{valueText(value)}</Code>
                      )}
                    </Fact>
                  ))}
                </dl>
              ) : null}
            </div>
          </Section>
        ) : null}
      </div>
    </Modal>
  )
}

import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { CaseView, IssueProposal } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { usePaths } from '@/shared/routing/usePaths'
import { Button } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { Modal } from '@/shared/ui/Dialog'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { useApproveAndExecute, usePropose } from '../api/hooks'

export type DraftAction = IssueProposal['action']

/** The longest IssueReport description the Host accepts. */
export const ISSUE_DESCRIPTION_MAX = 2000

/** Whether a ticket draft can be made now, and if not, why (a disabled control always says why). */
export function ticketAvailability(view: CaseView): { action: DraftAction | null; reason: string } {
  const res = view.result?.resolution
  const acts = view.availableActions
  if (!view.result) return { action: null, reason: t('Investigate the case first: a ticket is drafted from the analysis.') }
  if (!view.case.issue_report_id) {
    return acts.includes('CREATE_TICKET')
      ? { action: 'CREATE_ISSUE_REPORT', reason: '' }
      : { action: null, reason: t('Creating a ticket is not allowed in this case state or for your role.') }
  }
  if (view.case.jira_key) return { action: null, reason: t('The IssueReport and its Jira ticket already exist.') }
  if (res?.owner !== 'DEVELOPER') return { action: null, reason: t('The IssueReport exists. Only code faults (owner Developer) go to Jira.') }
  return acts.includes('PUSH_JIRA')
    ? { action: 'EXPORT_TO_JIRA', reason: '' }
    : { action: null, reason: t('Pushing to Jira is not allowed for your role.') }
}

/** The one ticket draft of the page, shared by the Copilot card and the Actions tab (a single source of truth). */
export function useTicketDraft(caseId: string) {
  const propose = usePropose(caseId)
  const [draft, setDraft] = useState<IssueProposal | null>(null)
  const start = async (action: DraftAction) => {
    setDraft(await propose.mutateAsync(action === 'EXPORT_TO_JIRA' ? 'EXPORT_TO_JIRA' : undefined))
  }
  return { draft, setDraft, start, busy: propose.isPending, error: propose.error as Error | null }
}

export type TicketDraftState = ReturnType<typeof useTicketDraft>

const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']

/**
 * The draft as a card: a short preview, Edit to change the fields, Review & submit to approve exactly this content.
 * Nothing is sent until the person approves in the dialog; the server records the approved payload's hash.
 */
export function TicketDraftCard({ view, state }: { view: CaseView; state: TicketDraftState }) {
  const { draft, setDraft } = state
  const [editing, setEditing] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const approve = useApproveAndExecute(view.case.id)
  if (!draft) return null
  const jira = draft.action === 'EXPORT_TO_JIRA'
  const p = draft.payload
  const set = (key: string, value: unknown) => setDraft({ ...draft, payload: { ...p, [key]: value } })
  const description = String(p.description ?? '')
  // The Host refuses a longer IssueReport description (Operations IssueModels: MaximumLength(2000)).
  const tooLong = !jira && description.length > ISSUE_DESCRIPTION_MAX
  const title = jira ? String(p.summary ?? '') : description.split('\n')[0]

  return (
    <div className="rounded-md border border-primary/40 bg-surface p-3 text-sm shadow-sm">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold">{jira ? t('Jira ticket draft') : t('IssueReport draft')}</span>
        <StatusBadge tone="amber">{t('Not submitted')}</StatusBadge>
      </div>
      <p className="font-medium">{title}</p>
      <p className="mt-0.5 text-xs text-ink-2">
        {jira
          ? `${t('Labels')}: ${(p.labels as string[] | undefined)?.join(', ') ?? '—'}`
          : `${t('Type')}: ${String(p.issueType)} · ${t('Severity')}: ${String(p.severity)} · ${t('{count} lines', { count: description.split('\n').length })}`}
      </p>

      {editing && (
        <div className="mt-2 grid gap-2">
          {jira ? (
            <label className="grid gap-1 text-xs text-ink-2">{t('Summary')}
              <input className={controlClass()} value={String(p.summary ?? '')} maxLength={240} onChange={(e) => set('summary', e.target.value)} />
            </label>
          ) : (
            <>
              <label className="grid gap-1 text-xs text-ink-2">{t('Severity')}
                <select className={controlClass()} value={String(p.severity)} onChange={(e) => set('severity', e.target.value)}>
                  {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-xs text-ink-2">{t('Description')}
                <textarea className={controlClass('area', 'min-h-56 font-mono text-xs')} rows={12} value={description} onChange={(e) => set('description', e.target.value)} />
                <span className={tooLong ? 'text-red-ink' : 'text-ink-2'}>{description.length}/{ISSUE_DESCRIPTION_MAX}</span>
              </label>
            </>
          )}
        </div>
      )}

      <div className="mt-2 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => { setDraft(null); setEditing(false) }}>{t('Discard')}</Button>
        <Button variant="outline" size="sm" onClick={() => setEditing(!editing)}>{editing ? t('Done editing') : t('Edit')}</Button>
        <Button variant="primary" size="sm" onClick={() => setReviewing(true)}>{t('Review & submit…')}</Button>
      </div>

      {reviewing && (
        <Modal title={jira ? t('Push to Jira') : t('Create IssueReport')} subtitle={t('You approve exactly this content. The AI never creates tickets by itself.')} onClose={() => setReviewing(false)} width="w-[640px]">
          <div className="grid gap-2 px-6 pt-4 pb-6 text-sm">
            {jira ? (
              <pre className="max-h-72 overflow-auto rounded-sm border border-outline bg-container p-2 text-xs whitespace-pre-wrap">{JSON.stringify(p, null, 2)}</pre>
            ) : (
              <>
                <p><span className="font-medium">{t('Type')}:</span> {String(p.issueType)} · <span className="font-medium">{t('Severity')}:</span> {String(p.severity)}</p>
                <pre className="max-h-72 overflow-auto rounded-sm border border-outline bg-container p-2 text-xs whitespace-pre-wrap">{description}</pre>
                {tooLong && (
                  <p className="rounded-sm bg-red-soft px-3 py-2 text-xs text-red-ink">
                    {t('The description has {count} characters; the system accepts at most {max}. Shorten it under Edit.', { count: description.length, max: ISSUE_DESCRIPTION_MAX })}
                  </p>
                )}
              </>
            )}
            {approve.error && <p className="rounded-sm bg-red-soft px-3 py-2 text-xs text-red-ink">{(approve.error as Error).message}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setReviewing(false)}>{t('Back')}</Button>
              <Button variant="primary" disabled={approve.isPending || tooLong || (jira ? !String(p.summary ?? '').trim() : !description.trim())}
                onClick={async () => { await approve.mutateAsync(draft); setReviewing(false); setDraft(null) }}>
                {approve.isPending ? t('Creating…') : t('Approve and create')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

/** The IssueReport / Jira ticket linked to the case, as the case records it. */
export function LinkedIssueStatus({ view }: { view: CaseView }) {
  const paths = usePaths()
  const c = view.case
  if (!c.issue_report_id && !c.jira_key) return <p className="text-sm text-muted">{t('No ticket yet.')}</p>
  return (
    <div className="grid gap-1 text-sm">
      {c.issue_report_id && (
        <p className="text-green-ink">
          ✓ {t('IssueReport created')}:{' '}
          <Link className="font-mono underline" to={paths.issues(c.issue_report_id)} title={t('Open the IssueReport')}>{c.issue_report_id}</Link>
        </p>
      )}
      {c.jira_key && (
        <p className="text-green-ink">✓ {t('Jira ticket')}: <a className="font-mono underline" href={c.jira_url ?? '#'} target="_blank" rel="noreferrer">{c.jira_key}</a></p>
      )}
    </div>
  )
}

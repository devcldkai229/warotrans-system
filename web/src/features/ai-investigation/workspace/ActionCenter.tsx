import type { CaseView } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { fmtTime, OWNER_LABEL } from '../model/labels'
import { VerificationPanel } from '../panels/VerificationPanel'
import { LinkedIssueStatus, ticketAvailability, type TicketDraftState } from './ticketDraft'
import { AiText } from '../components/AiText'

interface Props {
  view: CaseView
  ticket: TicketDraftState
  onDraftOpened: () => void
}

/**
 * What to do and by whom: the runbook (by actor, with its safety precondition and the expected result), the defect
 * draft for a developer, how the fix is verified, the linked ticket, and the case's lifecycle actions. Steps are
 * advice for people; nothing here commands a robot.
 */
export function ActionCenter({ view, ticket, onDraftOpened }: Props) {
  const res = view.result?.resolution
  const avail = ticketAvailability(view)
  return (
    <div className="grid gap-4">
      {!res ? <p className="text-sm text-muted">{t('No action plan in this analysis.')}</p> : (
        <section className="rounded-md border border-outline bg-surface p-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t('What to do, and who does it')}</h2>
            <span className="text-xs text-ink-2">{`${t('Owner')}: ${OWNER_LABEL[res.owner] ?? res.owner}`}</span>
          </div>
          {view.result?.exploration?.resolution_by_code && (
            <p className="mb-2 rounded-sm bg-amber-soft px-3 py-1.5 text-xs text-amber-ink">
              {t('The AI gave no plan for this anomaly; the system built these checks from the hypotheses. Review them before use.')}
            </p>
          )}
          <p className="mb-3 text-sm"><AiText>{res.summary}</AiText></p>
          {res.technician && (
            <div className="mb-3">
              <h3 className="text-xs font-semibold text-ink-2"><AiText>{res.technician.title}</AiText> · {res.technician.robot}</h3>
              <ol className="mt-1 grid gap-1.5 text-sm">
                {res.technician.checklist.map((s) => (
                  <li key={s.order} className="grid grid-cols-[24px_1fr] gap-1 rounded-sm bg-container px-3 py-2">
                    <span className="font-semibold">{s.order}.</span>
                    <div>
                      {s.safety_precondition && <p className="text-xs font-medium text-red-ink">⚠ {t('Before')}: <AiText>{s.safety_precondition}</AiText></p>}
                      <p><AiText>{s.instruction}</AiText></p>
                      <p className="text-xs text-ink-2">{t('Expect')}: <AiText>{s.expected_observation}</AiText></p>
                    </div>
                  </li>
                ))}
              </ol>
              <p className="mt-1 text-xs text-ink-2">{t('Escalate if')}: <AiText>{res.technician.escalate_if}</AiText></p>
            </div>
          )}
          {res.engineering && (
            <div className="mb-3 rounded-sm border border-outline p-3 text-sm">
              <h3 className="font-semibold">{t('Engineering defect draft')}: <AiText>{res.engineering.title}</AiText></h3>
              <p className="text-xs text-ink-2">{t('Suspected module')}: <span className="font-mono">{res.engineering.suspected_module}</span></p>
              <p className="mt-1"><span className="font-medium">{t('Expected')}:</span> <AiText>{res.engineering.expected_behaviour}</AiText></p>
              <p><span className="font-medium">{t('Observed')}:</span> <AiText>{res.engineering.observed_behaviour}</AiText></p>
              <p className="mt-1 font-medium">{t('Reproduction')}</p>
              <ol className="list-inside list-decimal text-xs">{res.engineering.reproduction.map((r, i) => <li key={i}><AiText>{r}</AiText></li>)}</ol>
              <p className="mt-1 text-xs"><span className="font-medium">{t('Regression test')}:</span> <AiText>{res.engineering.regression_test}</AiText></p>
            </div>
          )}
          <div className="rounded-sm bg-teal-soft px-3 py-2 text-xs text-teal-ink">
            <p className="font-semibold">{t('How we will know it is fixed')}: <AiText>{res.verification.method}</AiText></p>
            <ul className="list-inside list-disc">{res.verification.pass_criteria.map((c, i) => <li key={i}><AiText>{c}</AiText></li>)}</ul>
            <p>{t('Monitoring')}: <AiText>{res.verification.monitoring_window}</AiText></p>
          </div>
        </section>
      )}

      <section className="rounded-md border border-outline bg-surface p-4">
        <h2 className="mb-2 text-sm font-semibold">{t('Ticket')}</h2>
        <LinkedIssueStatus view={view} />
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {!avail.action && <span className="text-xs text-muted">{avail.reason}</span>}
          {ticket.draft ? (
            <Button variant="outline" size="sm" onClick={onDraftOpened}>{t('Open the draft in the Copilot')}</Button>
          ) : (
            <Button variant="primary" size="sm" disabled={!avail.action || ticket.busy} title={avail.reason || undefined}
              onClick={async () => { if (avail.action) { await ticket.start(avail.action); onDraftOpened() } }}>
              {avail.action === 'EXPORT_TO_JIRA' ? t('Draft the Jira ticket') : t('Draft a ticket')}
            </Button>
          )}
        </div>
        {ticket.error && <p className="mt-1 text-xs text-red-ink">{ticket.error.message}</p>}
      </section>

      <VerificationPanel view={view} />

      <section className="rounded-md border border-outline bg-surface p-4">
        <h2 className="mb-2 text-sm font-semibold">{t('Audit trail')}</h2>
        <ul className="grid gap-1 text-xs">
          {(view.case.audit ?? []).map((a, i) => (
            <li key={i}><span className="font-mono text-muted">{fmtTime(a.at)}</span> <span className="font-medium">{a.actor}</span> {a.action} <span className="text-ink-2">{a.detail}</span></li>
          ))}
          {(view.case.audit ?? []).length === 0 && <li className="text-muted">{t('Nothing recorded yet.')}</li>}
        </ul>
      </section>
    </div>
  )
}

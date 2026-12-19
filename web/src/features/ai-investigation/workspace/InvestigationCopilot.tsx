import { useEffect, useRef, useState } from 'react'
import type { CaseView, ChatMessage as Message } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { Button, IconButton } from '@/shared/ui/Button'
import { Icon } from '@/shared/ui/Icon'
import { Link } from 'react-router-dom'
import { usePaths } from '@/shared/routing/usePaths'
import { useAsk, useInvestigate } from '../api/hooks'
import { EvidenceChip } from '../components/EvidenceChip'
import { fmtTime } from '../model/labels'
import { ticketAvailability, TicketDraftCard, type TicketDraftState } from './ticketDraft'
import { AiText } from '../components/AiText'

const QUICK = [
  t('What happened first, and when?'),
  t('Why did the robot stop?'),
  t('Which evidence argues against the top hypothesis?'),
  t('Can a technician fix this, or is it a software defect?'),
  t('What should I check on the robot, step by step?'),
]

interface Props {
  view: CaseView
  selected: string | null
  onSelectEvidence: (id: string) => void
  ticket: TicketDraftState
  onCollapse?: () => void
}

/**
 * The case conversation: history with citation chips, suggestions, the ticket draft card, and a composer that stays
 * at the bottom while the thread scrolls on its own. Answers use only this case's evidence; the server drops any
 * sentence without a citation.
 */
export function InvestigationCopilot({ view, selected, onSelectEvidence, ticket, onCollapse }: Props) {
  const ask = useAsk(view.case.id)
  const investigate = useInvestigate(view.case.id)
  const [q, setQ] = useState('')
  const enabled = view.availableActions.includes('ASK')
  const avail = ticketAvailability(view)
  const end = useRef<HTMLDivElement>(null)
  const count = view.chat.length
  // What the person told the AI here is read again by a new analysis (as technician notes), so offer one once they did.
  const told = view.chat.some((m) => m.role === 'user')
  const canReanalyse = told && view.availableActions.includes('INVESTIGATE')
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [count, ask.isPending, ticket.draft])

  const send = (text: string) => {
    if (!text.trim() || ask.isPending) return
    // "Make a ticket" in the chat opens the same draft as the button: the person still reviews and approves it.
    ask.mutate(text.trim(), {
      onSuccess: (reply) => {
        if (reply.intent === 'DRAFT_TICKET' && avail.action && !ticket.draft && !ticket.busy) void ticket.start(avail.action)
      },
    })
    setQ('')
  }

  return (
    <section aria-label={t('Investigation Copilot')} className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex items-center gap-2 border-b border-outline px-4 py-2.5">
        <Icon name="bolt" size={16} />
        <h2 className="text-sm font-semibold">{t('Investigation Copilot')}</h2>
        <span className="truncate text-[11px] text-muted">{t('explains this case; every fact cites its evidence')}</span>
        {onCollapse && <IconButton size="sm" className="ml-auto" aria-label={t('Hide the Copilot')} title={t('Hide the Copilot')} onClick={onCollapse}><Icon name="close" size={14} /></IconButton>}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" aria-live="polite">
        {count === 0 && (
          <p className="rounded-md bg-container px-3 py-2 text-xs text-ink-2">
            {t('Ask in Vietnamese or English, and tell the AI what you saw or checked on site: it weighs that too. Facts cite the evidence they rest on (click a citation to inspect it); explanations say what the codes mean. Ask for a ticket when you are ready: you review the draft before anything is created.')}
          </p>
        )}
        <ul className="grid gap-2">
          {view.chat.map((m, i) => <ChatMessage key={i} m={m} view={view} selected={selected} onSelectEvidence={onSelectEvidence} />)}
          {ask.isPending && <li className="mr-6 animate-pulse rounded-md bg-container px-3 py-2 text-sm text-muted">{t('Thinking over the evidence…')}</li>}
        </ul>
        {ticket.draft && <div className="mt-3"><TicketDraftCard view={view} state={ticket} /></div>}
        <div ref={end} />
      </div>

      <div className="border-t border-outline px-4 py-2.5">
        {enabled ? (
          <>
            <div className="mb-2 flex gap-1 overflow-x-auto pb-0.5">
              <button type="button" disabled={!avail.action || ticket.busy || !!ticket.draft} title={avail.reason || undefined}
                className="shrink-0 rounded-full border border-primary/40 px-2.5 py-1 text-xs text-primary hover:bg-primary/10 disabled:border-outline disabled:text-muted"
                onClick={() => avail.action && void ticket.start(avail.action)}>
                {avail.action === 'EXPORT_TO_JIRA' ? t('Draft the Jira ticket') : t('Draft a ticket')}
              </button>
              {canReanalyse && (
                <button type="button" disabled={investigate.isPending} title={t('A new analysis reads what you told the AI in this chat and searches the evidence again.')}
                  className="shrink-0 rounded-full border border-primary/40 px-2.5 py-1 text-xs text-primary hover:bg-primary/10 disabled:border-outline disabled:text-muted"
                  onClick={() => investigate.mutate(undefined)}>
                  {t('Re-analyse with what I added')}
                </button>
              )}
              {QUICK.map((x) => (
                <button key={x} type="button" disabled={ask.isPending} className="shrink-0 rounded-full bg-container px-2.5 py-1 text-xs hover:bg-container-high" onClick={() => send(x)}>{x}</button>
              ))}
            </div>
            {!avail.action && !ticket.draft && <p className="mb-1 text-[11px] text-muted">{avail.reason}</p>}
            {ticket.error && <p className="mb-1 text-xs text-red-ink">{ticket.error.message}</p>}
            <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); send(q) }}>
              <textarea
                className="max-h-32 min-h-9 flex-1 resize-none rounded-sm border border-outline bg-surface px-3 py-2 text-sm focus:border-primary focus:outline-none"
                rows={1} value={q} maxLength={1000} placeholder={t('Ask about this incident…')} aria-label={t('Ask about this incident…')}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(q) } }}
              />
              <Button type="submit" variant="primary" disabled={ask.isPending || !q.trim()}>{t('Send')}</Button>
            </form>
            {ask.error && <p className="mt-1 text-xs text-red-ink">{(ask.error as Error).message}</p>}
          </>
        ) : <p className="text-xs text-muted">{t('Chat opens once the case has been investigated.')}</p>}
      </div>
    </section>
  )
}

type ChatSentence = NonNullable<Message['sentences']>[number]
type Block = { steps: boolean; sentences: ChatSentence[] }

/**
 * Sentences as reading blocks: paragraphs where the model starts a new part, and the next steps as a list. Answers from
 * before sentence kinds existed keep one paragraph per sentence.
 */
export function chatBlocks(sentences: ChatSentence[]): Block[] {
  const blocks: Block[] = []
  for (const s of sentences) {
    const steps = s.kind === 'NEXT_STEP'
    const last = blocks.at(-1)
    const legacy = s.kind === undefined
    if (!last || last.steps !== steps || (!steps && (legacy || s.new_paragraph))) blocks.push({ steps, sentences: [s] })
    else last.sentences.push(s)
  }
  return blocks
}

function ChatMessage({ m, view, selected, onSelectEvidence }: { m: Message; view: CaseView; selected: string | null; onSelectEvidence: (id: string) => void }) {
  const user = m.role === 'user'
  const chips = (s: ChatSentence) =>
    [...new Set(s.evidence_ids)].map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)
  return (
    <li className={cx('rounded-md px-3 py-2 text-sm', user ? 'ml-6 bg-primary/10' : 'mr-6 bg-container')}>
      <p className="mb-0.5 text-[10px] text-muted">{user ? m.actor : 'AI'} · {fmtTime(m.at)}</p>
      {user ? <p className="whitespace-pre-wrap">{m.text}</p> : (
        <>
          {m.understood && m.intent === 'ANSWER' && (
            <p className="mb-1.5 border-l-2 border-outline pl-2 text-[11px] italic text-ink-2">
              {t('Understood as')}: <AiText>{m.understood}</AiText>
            </p>
          )}
          {chatBlocks(m.sentences ?? []).map((b, j) => b.steps ? (
            <ul key={j} className="mb-1.5 grid list-disc gap-0.5 pl-5">
              {b.sentences.map((s, k) => <li key={k}><AiText>{s.text}</AiText> {chips(s)}</li>)}
            </ul>
          ) : (
            <p key={j} className="mb-1.5 leading-relaxed">
              {b.sentences.map((s, k) => <span key={k}><AiText>{s.text}</AiText> {chips(s)}{' '}</span>)}
            </p>
          ))}
          {m.intent === 'DRAFT_TICKET' && <TicketNote view={view} />}
          {m.insufficient && <p className="text-xs text-amber-ink">{t('The evidence does not answer this fully.')}</p>}
          {!!m.tool_calls && <p className="text-[10px] text-muted">{t('Checked {count} more piece(s) of evidence before answering', { count: m.tool_calls })}</p>}
          {!!m.dropped && <p className="text-[10px] text-muted">{t('Unsupported sentences removed')}: {m.dropped}</p>}
        </>
      )}
    </li>
  )
}

/** Under a "make a ticket" answer: the ticket the case already has (with its link), or why none can be drafted. */
function TicketNote({ view }: { view: CaseView }) {
  const paths = usePaths()
  const c = view.case
  if (c.issue_report_id || c.jira_key) {
    return (
      <p className="text-xs">
        {t('This case already has a ticket')}:{' '}
        {c.issue_report_id && <Link className="font-medium text-primary underline" to={paths.issues(c.issue_report_id)}>{t('open the IssueReport')}</Link>}
        {c.jira_key && <> · <a className="font-mono text-primary underline" href={c.jira_url ?? '#'} target="_blank" rel="noreferrer">{c.jira_key}</a></>}
      </p>
    )
  }
  const avail = ticketAvailability(view)
  return avail.action
    ? <p className="text-xs text-ink-2">{t('The draft opens below: review it, edit it, then approve. Nothing is created before you approve.')}</p>
    : <p className="text-xs text-amber-ink">{avail.reason}</p>
}

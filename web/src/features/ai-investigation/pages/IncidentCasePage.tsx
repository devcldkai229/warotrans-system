import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { Icon } from '@/shared/ui/Icon'
import { useCase } from '../api/hooks'
import { EvidenceIndex } from '../components/EvidenceChip'
import { isoMs } from '../model/labels'
import { ActionCenter } from '../workspace/ActionCenter'
import { DiagnosisTab } from '../workspace/DiagnosisTab'
import { EvidenceInspector } from '../workspace/EvidenceInspector'
import { EvidenceTab } from '../workspace/EvidenceTab'
import { IncidentHeader } from '../workspace/IncidentHeader'
import { IncidentOverview } from '../workspace/IncidentOverview'
import { InvestigationCopilot } from '../workspace/InvestigationCopilot'
import { useTicketDraft } from '../workspace/ticketDraft'

type Tab = 'overview' | 'diagnosis' | 'evidence' | 'actions' | 'copilot'

const WIDE = '(min-width: 1024px)'
const MIN_W = 320
const MAX_W = 760
const STORE = 'ai-incident-copilot'

function useWide(): boolean {
  const [wide, setWide] = useState(() => typeof window === 'undefined' || !window.matchMedia || window.matchMedia(WIDE).matches)
  useEffect(() => {
    if (!window.matchMedia) return
    const mq = window.matchMedia(WIDE)
    const on = () => setWide(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return wide
}

/** Copilot width and open state, remembered per browser (storage may be unavailable: then the defaults hold). */
function useCopilotLayout() {
  const read = (): { width: number; open: boolean } => {
    try {
      const v = JSON.parse(localStorage.getItem(STORE) ?? '') as { width?: number; open?: boolean }
      return { width: Math.min(MAX_W, Math.max(MIN_W, v.width ?? 420)), open: v.open ?? true }
    } catch {
      return { width: 420, open: true }
    }
  }
  const [layout, setLayout] = useState(read)
  useEffect(() => {
    try { localStorage.setItem(STORE, JSON.stringify(layout)) } catch { /* not remembered */ }
  }, [layout])
  return [layout, setLayout] as const
}

/**
 * Incident workspace: a fixed header; the main pane with Overview | Diagnosis | Evidence | Actions and an evidence
 * inspector docked under it; the Investigation Copilot on the right (resizable, collapsible), a tab of its own on a
 * narrow screen. The panes scroll independently, and the chat composer stays at the bottom.
 */
export function IncidentCasePage() {
  const { caseId = '' } = useParams()
  const query = useCase(caseId)
  const ticket = useTicketDraft(caseId)
  const wide = useWide()
  const [layout, setLayout] = useCopilotLayout()
  const [tab, setTab] = useState<Tab>('overview')
  const [selected, setSelected] = useState<string | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const row = useRef<HTMLDivElement>(null)
  const view = query.data
  const index = useMemo(() => new Map((view?.evidence.items ?? []).map((i) => [i.id, i])), [view?.evidence.items])

  const selectEvidence = useCallback((id: string) => {
    setSelected(id)
    const item = index.get(id)
    if (item) setCursor(isoMs(item.at))
  }, [index])
  const closeInspector = useCallback(() => setSelected(null), [])

  // The Copilot tab exists only on a narrow screen; widening moves it back beside the workspace.
  useEffect(() => { if (wide && tab === 'copilot') setTab('overview') }, [wide, tab])

  if (query.isLoading) return <p className="p-8 text-sm text-muted">{t('Loading…')}</p>
  if (query.error || !view) {
    return (
      <div className="p-8 text-sm">
        <Link to=".." relative="path" className="text-xs text-ink-2 hover:underline">← {t('All incidents')}</Link>
        <p className="mt-2 text-red-ink">{(query.error as Error)?.message ?? t('Not found')}</p>
      </div>
    )
  }

  const openDraft = () => (wide ? setLayout((l) => ({ ...l, open: true })) : setTab('copilot'))
  const tabs: { key: Tab; label: string }[] = [
    { key: 'overview', label: t('Overview') },
    { key: 'diagnosis', label: t('Diagnosis') },
    { key: 'evidence', label: `${t('Evidence')} (${view.evidence.items.length})` },
    { key: 'actions', label: t('Actions') },
    ...(!wide ? [{ key: 'copilot' as Tab, label: t('Copilot') }] : []),
  ]
  const onTabKey = (e: React.KeyboardEvent, i: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const next = (i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length
    setTab(tabs[next].key)
    document.getElementById(`incident-tab-${tabs[next].key}`)?.focus()
  }

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const right = row.current?.getBoundingClientRect().right ?? window.innerWidth
    const move = (ev: PointerEvent) => setLayout((l) => ({ ...l, width: Math.min(MAX_W, Math.max(MIN_W, right - ev.clientX)) }))
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const copilot = (onCollapse?: () => void) => (
    <InvestigationCopilot view={view} selected={selected} onSelectEvidence={selectEvidence} ticket={ticket} onCollapse={onCollapse} />
  )

  return (
    <EvidenceIndex.Provider value={index}>
      <div className="flex h-full min-h-0 flex-col">
        <IncidentHeader view={view} />
        <div ref={row} className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div role="tablist" aria-label={t('Incident workspace')} className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-outline-variant px-3 sm:px-5">
              {tabs.map((x, i) => (
                <button key={x.key} id={`incident-tab-${x.key}`} type="button" role="tab" aria-selected={tab === x.key} aria-controls="incident-panel"
                  tabIndex={tab === x.key ? 0 : -1} onKeyDown={(e) => onTabKey(e, i)} onClick={() => setTab(x.key)}
                  className={cx('-mb-px border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors duration-200',
                    tab === x.key ? 'border-primary font-semibold text-ink' : 'border-transparent text-ink-2 hover:text-ink')}>
                  {x.label}
                </button>
              ))}
              {wide && !layout.open && (
                <button type="button" onClick={() => setLayout((l) => ({ ...l, open: true }))}
                  className="ml-auto flex items-center gap-1 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary hover:bg-primary/15">
                  <Icon name="bolt" size={14} /> {t('Ask the Copilot')}
                </button>
              )}
            </div>
            {tab === 'copilot' ? (
              <div id="incident-panel" role="tabpanel" aria-labelledby="incident-tab-copilot" className="min-h-0 flex-1">{copilot()}</div>
            ) : (
              <div id="incident-panel" role="tabpanel" aria-labelledby={`incident-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto max-w-[1100px] px-4 py-4 sm:px-6">
                  {tab === 'overview' && <IncidentOverview view={view} selected={selected} onSelectEvidence={selectEvidence} onOpenTab={setTab} />}
                  {tab === 'diagnosis' && <DiagnosisTab view={view} selected={selected} onSelectEvidence={selectEvidence} />}
                  {tab === 'evidence' && <EvidenceTab view={view} selected={selected} cursor={cursor} onCursor={setCursor} onSelectEvidence={selectEvidence} />}
                  {tab === 'actions' && <ActionCenter view={view} ticket={ticket} onDraftOpened={openDraft} />}
                </div>
              </div>
            )}
            {selected && <EvidenceInspector id={selected} journalId={view.case.journal_id} series={view.evidence.series} onClose={closeInspector} />}
          </div>

          {wide && layout.open && (
            <>
              <div role="separator" aria-orientation="vertical" aria-label={t('Resize the Copilot')} aria-valuenow={layout.width} aria-valuemin={MIN_W} aria-valuemax={MAX_W}
                tabIndex={0} onPointerDown={startResize}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') setLayout((l) => ({ ...l, width: Math.min(MAX_W, l.width + 24) }))
                  if (e.key === 'ArrowRight') setLayout((l) => ({ ...l, width: Math.max(MIN_W, l.width - 24) }))
                }}
                className="w-1 shrink-0 cursor-col-resize bg-outline/60 hover:bg-primary/50 focus-visible:bg-primary" />
              <div className="min-h-0 shrink-0" style={{ width: layout.width }}>
                {copilot(() => setLayout((l) => ({ ...l, open: false })))}
              </div>
            </>
          )}
        </div>
      </div>
    </EvidenceIndex.Provider>
  )
}

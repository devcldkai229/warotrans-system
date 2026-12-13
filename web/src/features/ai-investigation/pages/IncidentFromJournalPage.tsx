import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { aiApi, type JournalDetection } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { Icon } from '@/shared/ui/Icon'

/** One request per journal at a time: a second mount (StrictMode, a double click) reuses the call in flight. */
const inFlight = new Map<string, Promise<JournalDetection>>()

function openCase(journalId: string): Promise<JournalDetection> {
  let p = inFlight.get(journalId)
  if (!p) {
    p = aiApi.fromJournal(journalId).finally(() => inFlight.delete(journalId))
    inFlight.set(journalId, p)
  }
  return p
}

/**
 * Shown the moment "Investigate with AI" is pressed: the AI opens (or finds) the journal's case here, then this page
 * is replaced by the incident workspace, which keeps updating until the AI has finished.
 */
export function IncidentFromJournalPage() {
  const { journalId = '' } = useParams()
  const navigate = useNavigate()
  const admin = useLocation().pathname.startsWith('/operations')
  const [state, setState] = useState<{ error?: string; noCase?: boolean }>({})

  useEffect(() => {
    let live = true
    openCase(journalId)
      .then((found) => {
        if (!live) return
        if (found.caseId) navigate(`${admin ? '/operations' : '/tech'}/incidents/${found.caseId}`, { replace: true })
        else setState({ noCase: true })
      })
      .catch((err: unknown) => { if (live) setState({ error: (err as Error).message }) })
    return () => { live = false }
  }, [journalId, navigate, admin])

  return (
    <div className="mx-auto max-w-3xl p-6">
      <Link to={`${admin ? '/monitor' : '/tech'}/journals/${journalId}`} className="text-sm text-ink-2 hover:underline">← {t('Back to the journal')}</Link>
      <div className="mt-4 rounded-lg border border-line bg-surface p-6">
        {state.error ? (
          <p className="text-sm text-red-ink">{state.error}</p>
        ) : state.noCase ? (
          <p className="text-sm text-ink-2">{t('The AI opened no case for this journal.')}</p>
        ) : (
          <div className="flex items-start gap-3" role="status" aria-live="polite">
            <Icon name="search" size={18} />
            <div>
              <p className="font-medium">{t('The AI is investigating this journal…')}</p>
              <p className="mt-1 text-sm text-ink-2">
                {t('It gathers the evidence of every robot of the request and opens the incident; the results appear by themselves when the AI has finished.')}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

import { useNavigate } from 'react-router-dom'
import { useAuth } from '@/features/auth/authContext'
import { ROLES } from '@/shared/auth/roles'
import { AI_ENABLED } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { Icon } from '@/shared/ui/Icon'

/**
 * Opens the AI investigation of this journal at once: the next page opens (or finds) the case and shows that the AI
 * is investigating; the incident fills in when the AI has finished (events, every robot's trajectory and plans, the
 * recordings). Shown only when the build enables the AI.
 */
export function InvestigateWithAiButton({ journalId }: { journalId: string }) {
  const navigate = useNavigate()
  const { isIn } = useAuth()
  if (!AI_ENABLED) return null
  // An Administrator works in the Admin Console (/operations); a Technician in the Technician Portal (/tech).
  const base = isIn(ROLES.admin) ? '/operations' : '/tech'
  return (
    <Button size="sm" variant="outline" onClick={() => navigate(`${base}/incidents/from-journal/${journalId}`)}>
      <Icon name="search" size={14} />
      {t('Investigate with AI')}
    </Button>
  )
}

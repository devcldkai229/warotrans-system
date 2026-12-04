import type { AccountRole } from '@/shared/api/contracts'
import { t } from '@/shared/i18n'
import { ROLE_DESCRIPTIONS } from './constants'

/** What each role works on. A role is all an account has: what the role sees on its screens is what it may do. */
const ROLE_FACTS: Record<AccountRole, { console: string; robots: string | null }> = {
  ADMIN: { console: t('Yes'), robots: null },
  STAFF: { console: t('No: works in the mobile app'), robots: null },
  TECHNICIAN: { console: t('Yes (technician portal)'), robots: t('Only the robots assigned to the account') },
}

/** Under the role picker: what the chosen role may do, so an Admin knows what they are handing out before they save. */
export function RoleSummary({ role }: { role: AccountRole }) {
  const facts = ROLE_FACTS[role]
  return (
    <div className="mt-2 rounded-sm bg-container px-3 py-2.5 text-xs text-ink-2" aria-live="polite">
      <p>{ROLE_DESCRIPTIONS[role]}</p>
      <dl className="mt-2 flex flex-col gap-1">
        <div className="flex gap-2">
          <dt className="shrink-0 text-muted">{t('Web console')}</dt>
          <dd>{facts.console}</dd>
        </div>
        {facts.robots ? (
          <div className="flex gap-2">
            <dt className="shrink-0 text-muted">{t('Robots')}</dt>
            <dd>{facts.robots}</dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}

import type { ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { t } from '@/shared/i18n'
import type { RoleSet } from '@/shared/auth/roles'
import { Button } from '@/shared/ui/Button'
import { useAuth } from './authContext'

type Needs = RoleSet | readonly RoleSet[]

/**
 * Shows its children only to the roles listed (what a role sees is what it may do). It hides what the server would
 * refuse anyway; the server still checks the role on every request.
 */
export function ForRoles({ roles, children, fallback = null }: { roles: Needs; children: ReactNode; fallback?: ReactNode }) {
  const { isIn } = useAuth()
  return isIn(roles) ? <>{children}</> : <>{fallback}</>
}

/** Route guard: a person who types the address of a screen their role does not include lands here, not on a wall of 403s. */
export function RequireRoles({ roles, children }: { roles: Needs; children: ReactNode }) {
  const { isIn } = useAuth()
  const navigate = useNavigate()
  if (isIn(roles)) return <>{children}</>

  return (
    <div className="grid h-full min-h-[24rem] place-items-center px-6">
      <div className="max-w-md text-center" role="alert">
        <h1 className="text-xl font-book">{t('You do not have access to this page')}</h1>
        <p className="mt-2 text-sm text-ink-2">{t('Your role does not include it. Ask an administrator if you need it.')}</p>
        <Button className="mt-5" variant="tonal" onClick={() => navigate(-1)}>
          {t('Go back')}
        </Button>
      </div>
    </div>
  )
}

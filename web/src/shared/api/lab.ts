/**
 * Fault Injection Lab (/api/lab). Test benches only: the Host maps these routes only with Lab:Enabled (Admin or Technician, never in Production),
 * and the web has the page at /lab when built with VITE_LAB_ENABLED=true or in development (npm run dev).
 */
import { apiFetch } from './client'

export interface LabScenario {
  id: string
  title: string
  description: string
  /** ROBOT (the gateway does it), HOST (the backend does it) or OPERATOR (a person does it; the Lab records when). */
  executor: 'ROBOT' | 'HOST' | 'OPERATOR'
  defaultTtlSeconds: number
  /** The longest it may last (900 s; a breakdown 3600 s). */
  maxTtlSeconds?: number
  /** Detectors the AI should raise: for grading only, never given to the AI. */
  expected: string[]
  defaultParameters: Record<string, string>
  robotCount: number
}

export interface LabInjection {
  id: string
  scenarioId: string
  title: string
  executor: string
  robotCode: string | null
  transportRequestId: string | null
  parameters: Record<string, string>
  injectedAt: string
  expiresAt: string
  /** ACTIVE, STOPPED, EXPIRED or FAILED */
  status: string
  clearedAt: string | null
  detail: string | null
  injectedBy: string | null
}

/** A robot as the Lab lists it (kept apart from the fleet routes so the page needs nothing else). */
export interface LabRobot {
  code: string
  name: string
  isOnline: boolean
  status: string
  errorCode: string | null
}

/** PR-01: the robot (simulated or real, with LAB_ENABLED) breaks down until the injection is stopped. */
export const BREAKDOWN_SCENARIO = 'PR-01'

export interface LabInjectRequest {
  scenarioId: string
  robotCode?: string | null
  transportRequestId?: string | null
  ttlSeconds?: number | null
  parameters?: Record<string, string>
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json' },
})

export const labApi = {
  scenarios: () => apiFetch<LabScenario[]>('/api/lab/scenarios'),
  injections: () => apiFetch<LabInjection[]>('/api/lab/injections'),
  robots: () => apiFetch<LabRobot[]>('/api/lab/robots'),
  inject: (body: LabInjectRequest) => apiFetch<LabInjection>('/api/lab/injections', post(body)),
  stop: (id: string) => apiFetch<LabInjection>(`/api/lab/injections/${id}/stop`, post({})),
}

export const LAB_ENABLED = import.meta.env.VITE_LAB_ENABLED === 'true' || import.meta.env.DEV

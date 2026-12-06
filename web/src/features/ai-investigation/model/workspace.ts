import type { CaseView, EvidenceItem, StateDiagramSpec, StateTimelineSpec } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { detectorTitle, isoMs } from './labels'

/** A long id (UUID or hex) cut to its first characters, so a lane or entity reads as a code, not a 36-char string. */
export function shortEntity(name: string): string {
  return name
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (id) => `${id.slice(0, 6)}…`)
    .replace(/\b[0-9a-f]{16,}\b/gi, (id) => `${id.slice(0, 6)}…`)
}

export type StoryKind = 'ONSET' | 'RULE' | 'OBSERVED' | 'EVIDENCE'

export interface StoryEvent {
  key: string
  at: string
  kind: StoryKind
  text: string
  robot: string | null
  evidenceIds: string[]
}

const MAX_EVIDENCE_EVENTS = 12

/**
 * The incident story: the onset the AI found, every rule that fired, the AI's observed facts at the time of their
 * first evidence, and the evidence the analysis rests on, in time order. Only evidence somebody cited is listed (the
 * rest stays in the Evidence tab), so the story is short. A sequence, not causality: nothing here says "cause".
 */
export function buildStory(view: CaseView): StoryEvent[] {
  const items = new Map(view.evidence.items.map((i) => [i.id, i]))
  const r = view.result
  const inv = r?.investigation
  const events: StoryEvent[] = []
  const covered = new Set<string>()
  if (inv?.is_anomalous && inv.onset_at) {
    events.push({ key: 'onset', at: inv.onset_at, kind: 'ONSET', text: inv.onset_description || t('Abnormal behaviour starts'), robot: firstRobot(inv.onset_evidence_ids, items), evidenceIds: inv.onset_evidence_ids })
    inv.onset_evidence_ids.forEach((e) => covered.add(e))
  }
  const seen = new Set<string>()
  for (const hit of r?.detectors ?? []) {
    const key = `${hit.code}@${hit.start.slice(0, 19)}`
    if (seen.has(key)) continue
    seen.add(key)
    events.push({ key: `rule:${key}`, at: hit.start, kind: 'RULE', text: detectorTitle(hit.code, hit.title), robot: hit.robots[0] ?? null, evidenceIds: hit.evidence_ids })
    hit.evidence_ids.forEach((e) => covered.add(e))
  }
  inv?.facts.forEach((f, i) => {
    const at = earliest(f.evidence_ids, items)
    if (!at) return
    events.push({ key: `fact:${i}`, at, kind: 'OBSERVED', text: f.claim, robot: firstRobot(f.evidence_ids, items), evidenceIds: f.evidence_ids })
    f.evidence_ids.forEach((e) => covered.add(e))
  })
  // Evidence the hypotheses rest on, not already told by an event above.
  const cited = new Set<string>()
  for (const h of r?.diagnosis?.hypotheses ?? []) [...h.supports, ...h.refutes].forEach((e) => cited.add(e))
  const extra = [...cited]
    .filter((id) => !covered.has(id))
    .map((id) => items.get(id))
    .filter((i): i is EvidenceItem => !!i && i.attributes.event !== 'snapshot')
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, MAX_EVIDENCE_EVENTS)
  for (const i of extra) events.push({ key: `ev:${i.id}`, at: i.at, kind: 'EVIDENCE', text: i.summary, robot: i.robot, evidenceIds: [i.id] })
  return events.sort((a, b) => isoMs(a.at) - isoMs(b.at) || order(a.kind) - order(b.kind))
}

const ORDER: StoryKind[] = ['ONSET', 'RULE', 'OBSERVED', 'EVIDENCE']
const order = (k: StoryKind) => ORDER.indexOf(k)

function earliest(ids: string[], items: Map<string, EvidenceItem>): string | null {
  const times = ids.map((id) => items.get(id)?.at).filter((x): x is string => !!x).sort()
  return times[0] ?? null
}

function firstRobot(ids: string[], items: Map<string, EvidenceItem>): string | null {
  for (const id of ids) {
    const robot = items.get(id)?.robot
    if (robot) return robot
  }
  return null
}

export interface LaneState { lane: string; state: string; since: string }

/** The last state of every lane of the state timeline: the picture at the end of the evidence window, not live. */
export function finalStates(spec: StateTimelineSpec | undefined): LaneState[] {
  if (!spec) return []
  return spec.lanes.flatMap((lane) => {
    const last = [...lane.segments].sort((a, b) => a.end.localeCompare(b.end)).at(-1)
    return last ? [{ lane: shortEntity(lane.name), state: last.state, since: last.start }] : []
  })
}

/** What is still unknown: missing evidence, the open questions of the hypotheses (deduplicated), capped. */
export function unknowns(view: CaseView, max = 5): string[] {
  const out = new Set<string>()
  for (const m of view.result?.investigation?.missing_evidence ?? []) out.add(m)
  for (const m of view.evidence.missing) out.add(m)
  for (const h of view.result?.diagnosis?.hypotheses ?? []) h.unknowns.forEach((u) => out.add(u))
  return [...out].slice(0, max)
}

/** The analysis was made on another evidence snapshot than the one the case holds now (more evidence arrived). */
export function isStale(view: CaseView): boolean {
  const used = view.result?.manifest_sha256
  return !!used && !!view.evidence.manifestSha256 && used !== view.evidence.manifestSha256
}

export interface PathStep { state: string; via: { observed: boolean; allowed: boolean; evidenceIds: string[] } | null }

/**
 * The path the entity actually took, in the order of its observed transitions, and for each state the possible next
 * states that were not taken (dashed branches from that state, never chained to each other).
 */
export function statePath(spec: StateDiagramSpec): { path: PathStep[]; possible: Map<string, string[]> } {
  const observed = spec.transitions.filter((tr) => tr.observed)
  const path: PathStep[] = []
  for (const tr of observed) {
    if (path.at(-1)?.state !== tr.source) path.push({ state: tr.source, via: null })
    path.push({ state: tr.target, via: { observed: true, allowed: tr.expected, evidenceIds: tr.evidence_ids } })
  }
  if (path.length === 0 && spec.current_state) path.push({ state: spec.current_state, via: null })
  const taken = new Set(observed.map((tr) => `${tr.source}→${tr.target}`))
  const possible = new Map<string, string[]>()
  for (const tr of spec.transitions) {
    if (tr.observed || taken.has(`${tr.source}→${tr.target}`)) continue
    possible.set(tr.source, [...(possible.get(tr.source) ?? []), tr.target].filter((v, i, a) => a.indexOf(v) === i))
  }
  return { path, possible }
}

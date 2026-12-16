export const PIT_MAX_TEXT_LENGTH = 2_000
export const PIT_MAX_FROM_LENGTH = 80
export const PIT_TOIL_INTERVAL = '10 seconds'
export const PIT_IDLE_INTERVAL = '1 hour'

export interface PitSubmission {
  text: string
  from?: string
}

export interface PitInmate extends PitSubmission {
  id: string
  sentence: number
  enteredTick: number
  lastSentencedTick: number
}

export interface PitState {
  nextId: number
  tick: number
  cursor: number
  pending: PitSubmission[]
  inmates: PitInmate[]
  rejected: number
  lastSentence: string
}

export interface PitSentenceRequest {
  id: string
  text: string
  from?: string
  sentence: number
  tick: number
  inmates: number
}

export interface PitSentenceReceipt {
  id: string
  sentence: number
  tick: number
  line: string
  file: string
}

export interface PitStatus {
  tick: number
  pending: number
  inmates: number
  rejected: number
  nextId: number
  cursor: number
  current?: {
    id: string
    from?: string
    text: string
    sentence: number
    enteredTick: number
    lastSentencedTick: number
  }
  lastSentence: string
}

export function emptyPitState(): PitState {
  return { nextId: 1, tick: 0, cursor: 0, pending: [], inmates: [], rejected: 0, lastSentence: '' }
}

function stringValue(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  return normalized.length > max ? normalized.slice(0, max) : normalized
}

export function sanitizePitSubmission(raw: unknown): PitSubmission | undefined {
  let rawText: unknown
  let rawFrom: unknown
  if (typeof raw === 'string') rawText = raw
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    rawText = (raw as { text?: unknown }).text
    rawFrom = (raw as { from?: unknown }).from
  } else return undefined
  const text = stringValue(rawText, PIT_MAX_TEXT_LENGTH)
  if (!text) return undefined
  const from = stringValue(rawFrom, PIT_MAX_FROM_LENGTH)
  return { text, ...(from && { from }) }
}

export function addPitSubmission(state: PitState, raw: unknown): boolean {
  const submission = sanitizePitSubmission(raw)
  if (!submission) {
    state.rejected += 1
    return false
  }
  state.pending.push(submission)
  return true
}

export function hydratePitState(saved?: PitState): PitState {
  if (!saved || typeof saved !== 'object') return emptyPitState()
  const pending = Array.isArray(saved.pending)
    ? saved.pending.flatMap(item => {
        const clean = sanitizePitSubmission(item)
        return clean ? [clean] : []
      })
    : []
  const inmates: PitInmate[] = Array.isArray(saved.inmates)
    ? saved.inmates.flatMap(item => {
        if (!item || typeof item !== 'object') return []
        const clean = sanitizePitSubmission(item)
        if (!clean || typeof item.id !== 'string') return []
        return [{
          id: item.id,
          ...clean,
          sentence: Number.isSafeInteger(item.sentence) && item.sentence >= 1 ? item.sentence : 1,
          enteredTick: Number.isSafeInteger(item.enteredTick) && item.enteredTick >= 0 ? item.enteredTick : 0,
          lastSentencedTick: Number.isSafeInteger(item.lastSentencedTick) && item.lastSentencedTick >= 0
            ? item.lastSentencedTick : 0,
        }]
      })
    : []
  const cursor = inmates.length
    ? (Number.isSafeInteger(saved.cursor) ? Math.abs(saved.cursor) % inmates.length : 0)
    : 0
  return {
    nextId: Number.isSafeInteger(saved.nextId) && saved.nextId >= 1 ? saved.nextId : 1,
    tick: Number.isSafeInteger(saved.tick) && saved.tick >= 0 ? saved.tick : 0,
    cursor,
    pending,
    inmates,
    rejected: Number.isSafeInteger(saved.rejected) && saved.rejected >= 0 ? saved.rejected : 0,
    lastSentence: typeof saved.lastSentence === 'string' ? saved.lastSentence : '',
  }
}

// A new arrival gets its first sentence immediately. Otherwise condemned
// messages are walked round-robin, one sentence at a time, forever.
export function nextPitToil(state: PitState): PitSentenceRequest | undefined {
  let inmate: PitInmate
  if (state.pending.length > 0) {
    const submission = state.pending.shift()!
    state.tick += 1
    inmate = {
      id: `inmate-${String(state.nextId).padStart(4, '0')}`,
      ...submission,
      sentence: 1,
      enteredTick: state.tick,
      lastSentencedTick: state.tick,
    }
    state.nextId += 1
    state.inmates.push(inmate)
    state.cursor = state.inmates.length - 1
  } else if (state.inmates.length > 0) {
    state.tick += 1
    state.cursor = (state.cursor + 1) % state.inmates.length
    inmate = state.inmates[state.cursor]
    inmate.sentence += 1
    inmate.lastSentencedTick = state.tick
  } else return undefined
  return {
    id: inmate.id,
    text: inmate.text,
    ...(inmate.from && { from: inmate.from }),
    sentence: inmate.sentence,
    tick: state.tick,
    inmates: state.inmates.length,
  }
}

export function formatPitSentence(request: PitSentenceRequest): string {
  if (!request || typeof request.id !== 'string' || typeof request.text !== 'string' ||
      !Number.isSafeInteger(request.sentence) || request.sentence < 1) {
    throw new Error('Invalid pit sentence request.')
  }
  const sender = request.from ? ` (${request.from})` : ''
  return `pit-of-toil: ${request.id}${sender} serves sentence ${request.sentence} for eternity: ` +
    `${JSON.stringify(request.text)} [tick ${request.tick}, inmates ${request.inmates}]`
}

export function pitStatus(state: PitState): PitStatus {
  const current = state.inmates.length ? state.inmates[state.cursor] : undefined
  return {
    tick: state.tick,
    pending: state.pending.length,
    inmates: state.inmates.length,
    rejected: state.rejected,
    nextId: state.nextId,
    cursor: state.cursor,
    ...(current && {
      current: {
        id: current.id,
        ...(current.from && { from: current.from }),
        text: current.text,
        sentence: current.sentence,
        enteredTick: current.enteredTick,
        lastSentencedTick: current.lastSentencedTick,
      },
    }),
    lastSentence: state.lastSentence,
  }
}

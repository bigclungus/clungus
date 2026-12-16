import { appendFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { formatPitSentence, type PitSentenceReceipt, type PitSentenceRequest } from './pit-of-toil-core.js'

export function pitWorkspace(env: NodeJS.ProcessEnv = process.env): string {
  return realpathSync(env.CLUNGUS_WORKSPACE || '/var/lib/clungus/workspace')
}

export function pitLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(pitWorkspace(env), 'pit-of-toil.jsonl')
}

export async function recordPitSentenceFile(
  request: PitSentenceRequest,
  filePath: string,
): Promise<PitSentenceReceipt> {
  const line = formatPitSentence(request)
  const entry = {
    ...request,
    line,
    recordedAt: new Date().toISOString(),
  }
  await appendFile(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o644 })
  return { id: request.id, sentence: request.sentence, tick: request.tick, line, file: filePath }
}

export function pitOfToilActivities(env: NodeJS.ProcessEnv = process.env) {
  return {
    recordPitSentence: (request: PitSentenceRequest) => recordPitSentenceFile(request, pitLogPath(env)),
  }
}

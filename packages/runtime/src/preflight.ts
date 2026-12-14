import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Pool } from 'pg'
import { readLivePools } from '../../harness/src/backends.js'
import { schemaVersion } from '../../storage/src/schema.js'
import { checkMemoryIndex, pathToMemoryFile } from './memory.js'
import { readPersona } from './persona.js'

export class PreflightError extends Error {}

function fail(reason: string): never {
  throw new PreflightError(`Preflight failed: ${reason}`)
}

function isDirectory(path: string) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function personaPath() {
  return resolve(process.env.CLUNGUS_PERSONA_FILE || joinState('persona.md'))
}

function joinState(name: string) {
  return resolve(process.env.CLUNGUS_STATE_DIR || '.clungus', name)
}

export interface PreflightInput {
  db: Pool
  shell: boolean
}

// Deterministic startup check shared by the worker and gateway. Each failure
// names one reason so a restart loop or canary failure is easy to diagnose.
export async function preflight({ db, shell }: PreflightInput): Promise<void> {
  if (shell) {
    const workspace = process.env.CLUNGUS_WORKSPACE
    if (!workspace) fail('CLUNGUS_WORKSPACE is not set')
    if (!isDirectory(workspace)) fail(`CLUNGUS_WORKSPACE is not a directory (${workspace})`)
    const state = process.env.CLUNGUS_STATE_DIR
    if (!state) fail('CLUNGUS_STATE_DIR is not set')
    if (!isDirectory(state)) fail(`CLUNGUS_STATE_DIR is not a directory (${state})`)
  }

  const persona = await readPersona()
  if (!persona.text.trim()) fail(`persona document is empty or missing (${personaPath()})`)

  try { checkMemoryIndex() } catch (error) {
    fail(`memory index: ${error instanceof Error ? error.message : String(error)}`)
  }

  const config = process.env.CLUNGUS_INFERENCE_CONFIG
  if (config) {
    if (!isDirectory(dirname(config))) fail(`inference config directory is missing (${dirname(config)})`)
    try { readLivePools() } catch (error) {
      fail(`inference config: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let row: { events: string | null; jobs: string | null; version: number | null }
  try {
    const result = await db.query(`SELECT
      to_regclass('clungus_events')::text AS events,
      to_regclass('clungus_jobs')::text AS jobs,
      (SELECT version FROM clungus_schema WHERE id = 1) AS version`)
    row = result.rows[0]
  } catch (error) {
    fail(`database: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!row?.events || !row.jobs) fail('database schema tables are missing')
  if (row.version !== schemaVersion) fail(`database schema version ${row.version ?? 'missing'} does not match ${schemaVersion}`)

  // Resolve the memory path so a broken identity location is reported here,
  // not on the first model turn.
  const memoryPath = pathToMemoryFile()
  if (!isDirectory(dirname(memoryPath))) fail(`memory directory is missing (${dirname(memoryPath)})`)
}

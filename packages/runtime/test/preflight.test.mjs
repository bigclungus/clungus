import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyMemoryPlan } from '../../../dist/packages/runtime/src/memory.js'
import { PreflightError, preflight } from '../../../dist/packages/runtime/src/preflight.js'

function fakeDb(version = 1) {
  return { query: async () => ({ rows: [{ events: 'clungus_events', jobs: 'clungus_jobs', version }] }) }
}

test('startup preflight validates identity, memory index, dirs, config and schema', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clungus-preflight-'))
  const workspace = join(dir, 'workspace')
  const state = join(dir, 'state')
  await mkdir(workspace)
  await mkdir(state)
  const keys = ['CLUNGUS_PERSONA_FILE', 'CLUNGUS_MEMORY_FILE', 'CLUNGUS_MEMORY_DIR',
    'CLUNGUS_WORKSPACE', 'CLUNGUS_STATE_DIR', 'CLUNGUS_INFERENCE_CONFIG']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  process.env.CLUNGUS_PERSONA_FILE = join(dir, 'persona.md')
  delete process.env.CLUNGUS_MEMORY_FILE
  delete process.env.CLUNGUS_MEMORY_DIR
  process.env.CLUNGUS_WORKSPACE = workspace
  process.env.CLUNGUS_STATE_DIR = state
  delete process.env.CLUNGUS_INFERENCE_CONFIG
  t.after(async () => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    await rm(dir, { recursive: true, force: true })
  })

  await writeFile(process.env.CLUNGUS_PERSONA_FILE, 'short voice\n')
  applyMemoryPlan({ write: [{ name: 'topic.md', body: '# Topic\n\nFact.' }], remove: [] })
  await preflight({ db: fakeDb(), shell: true })

  await assert.rejects(preflight({ db: fakeDb(2), shell: true }), PreflightError)
  await assert.rejects(preflight({ db: fakeDb(2), shell: true }), /database schema version 2 does not match 1/)

  delete process.env.CLUNGUS_WORKSPACE
  await assert.rejects(preflight({ db: fakeDb(), shell: true }), /CLUNGUS_WORKSPACE is not set/)
  process.env.CLUNGUS_WORKSPACE = workspace

  await writeFile(join(dir, 'memory.md'), '# stale index\n')
  await preflight({ db: fakeDb(), shell: true })
  assert.match(await readFile(join(dir, 'memory.md'), 'utf8'), /\[topic\.md\]\(memory\/topic\.md\)/)

  await writeFile(process.env.CLUNGUS_PERSONA_FILE, '')
  await assert.rejects(preflight({ db: fakeDb(), shell: true }), /persona document is empty or missing/)
  await writeFile(process.env.CLUNGUS_PERSONA_FILE, 'short voice\n')

  process.env.CLUNGUS_INFERENCE_CONFIG = join(dir, 'bad-config.json')
  await writeFile(process.env.CLUNGUS_INFERENCE_CONFIG, 'not json')
  await assert.rejects(preflight({ db: fakeDb(), shell: true }), /inference config/)
})

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  addPitSubmission,
  emptyPitState,
  formatPitSentence,
  hydratePitState,
  nextPitToil,
  PIT_MAX_TEXT_LENGTH,
  pitStatus,
  sanitizePitSubmission,
} from '../../../dist/packages/runtime/src/pit-of-toil-core.js'
import { recordPitSentenceFile } from '../../../dist/packages/runtime/src/pit-of-toil.js'

test('pit submissions are normalized and invalid input is rejected', () => {
  assert.deepEqual(sanitizePitSubmission('  bad   message\nnow  '), { text: 'bad message now' })
  assert.deepEqual(sanitizePitSubmission({ text: 'hello', from: ' graeme ' }), { text: 'hello', from: 'graeme' })
  assert.equal(sanitizePitSubmission(''), undefined)
  assert.equal(sanitizePitSubmission({ text: 123 }), undefined)
  assert.equal(sanitizePitSubmission(null), undefined)
  assert.equal(sanitizePitSubmission('x'.repeat(PIT_MAX_TEXT_LENGTH + 20)).text.length, PIT_MAX_TEXT_LENGTH)

  const state = emptyPitState()
  assert.equal(addPitSubmission(state, { text: '   ' }), false)
  assert.equal(state.rejected, 1)
  assert.equal(state.pending.length, 0)
  assert.equal(addPitSubmission(state, { text: 'bad thing', from: 'graeme' }), true)
  assert.equal(state.pending.length, 1)
})

test('new arrivals are sentenced immediately, then the pit rotates forever', () => {
  const state = emptyPitState()
  assert.equal(nextPitToil(state), undefined)

  addPitSubmission(state, { text: 'first bad message', from: 'graeme' })
  const first = nextPitToil(state)
  assert.deepEqual(first, {
    id: 'inmate-0001', text: 'first bad message', from: 'graeme', sentence: 1, tick: 1, inmates: 1,
  })

  addPitSubmission(state, { text: 'second bad message' })
  const second = nextPitToil(state)
  assert.equal(second.id, 'inmate-0002')
  assert.equal(second.sentence, 1)
  assert.equal(second.tick, 2)
  assert.equal(second.inmates, 2)

  const rotated = nextPitToil(state)
  assert.equal(rotated.id, 'inmate-0001')
  assert.equal(rotated.sentence, 2)
  assert.equal(rotated.tick, 3)
  assert.equal(rotated.inmates, 2)

  addPitSubmission(state, { text: 'third, urgent' })
  const urgent = nextPitToil(state)
  assert.equal(urgent.id, 'inmate-0003')
  assert.equal(urgent.sentence, 1)
  assert.equal(state.pending.length, 0)

  const status = pitStatus(state)
  assert.equal(status.inmates, 3)
  assert.equal(status.current.id, 'inmate-0003')
  assert.equal(status.tick, 4)
})

test('saved pit state hydrates and line formatting is deterministic', () => {
  const state = emptyPitState()
  addPitSubmission(state, { text: 'keep me', from: 'room' })
  const request = nextPitToil(state)
  const line = formatPitSentence(request)
  state.lastSentence = line
  const hydrated = hydratePitState(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(hydrated, state)
  assert.equal(line, 'pit-of-toil: inmate-0001 (room) serves sentence 1 for eternity: "keep me" [tick 1, inmates 1]')
  assert.throws(() => formatPitSentence({ ...request, sentence: 0 }), /Invalid pit sentence/)
})

test('recordPitSentence appends one JSON line and returns the history receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clungus-pit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'pit-of-toil.jsonl')
  const request = { id: 'inmate-0001', text: 'first bad message', from: 'graeme', sentence: 1, tick: 1, inmates: 1 }
  const receipt = await recordPitSentenceFile(request, file)
  assert.equal(receipt.id, request.id)
  assert.equal(receipt.sentence, 1)
  assert.equal(receipt.file, file)
  assert.match(receipt.line, /serves sentence 1 for eternity/)
  const second = await recordPitSentenceFile({ ...request, sentence: 2, tick: 2 }, file)
  assert.equal(second.sentence, 2)
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].text, 'first bad message')
  assert.equal(lines[1].sentence, 2)
  assert.equal(lines[0].line, receipt.line)
})

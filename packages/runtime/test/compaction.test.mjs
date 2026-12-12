import assert from 'node:assert/strict'
import test from 'node:test'
import { compactionInput, groundedSummary } from '../../../dist/packages/runtime/src/compaction.js'

const source = (seq, content) => ({ roomId: 'discord:1', seq, authorName: 'Leah', kind: 'inbound', content })
const batch = { roomId: 'discord:1', fromSeq: 7, throughSeq: 8, events: [source(7, 'Keep the purple one.'), source(8, 'x'.repeat(3000))] }

test('coverage follows the exact prefix passed to the model', () => {
  const { records } = compactionInput(batch, 2400, 512)
  assert.deepEqual(records.map(r => r.seq), [7])
  const note = '[{"text":"Leah favored purple.","sources":[7]}]'
  assert.equal(groundedSummary(note, records), '[#7] Leah favored purple.')
  assert.throws(() => groundedSummary(note.replace('[7]', '[8]'), records), /source references/)
})

test('a clipped single event always carries an explicit source pointer', () => {
  const { records } = compactionInput({ ...batch, fromSeq: 8, events: [batch.events[1]] }, 2400, 512)
  assert.equal(records[0].partial, true)
  assert.ok(records[0].content.length < batch.events[1].content.length)
  const summary = groundedSummary('[{"text":"Leah posted a string.","sources":[8]}]', records)
  assert.match(summary, /Only excerpts were summarized for #8/)
})

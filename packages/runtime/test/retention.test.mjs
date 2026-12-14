import assert from 'node:assert/strict'
import test from 'node:test'
import { pruneRetention, retentionPolicy } from '../../../dist/packages/runtime/src/retention.js'

test('retention prunes bounded old rows and preserves live history', async () => {
  const calls = []
  const db = {
    query: async (sql, params) => {
      calls.push({ sql, params })
      return { rowCount: calls.length }
    },
  }
  const receipt = await pruneRetention(db)
  assert.deepEqual(receipt, { jobRuns: 1, outbox: 2, images: 3 })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.params), [
    [retentionPolicy.jobRunDays], [retentionPolicy.outboxDays], [retentionPolicy.discordImageDays],
  ])
  assert.match(calls[0].sql, /newer\.started_at/)
  assert.match(calls[0].sql, /status IN \('running','waiting'\)/)
  assert.match(calls[1].sql, /state = 'done'/)
  assert.match(calls[2].sql, /clungus_events/)
})

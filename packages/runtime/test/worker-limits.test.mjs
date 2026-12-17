import assert from 'node:assert/strict'
import test from 'node:test'
import { canaryProbeTaskQueue, jobsConcurrency } from '../../../dist/packages/runtime/src/worker-limits.js'

test('jobs worker bounds activity and workflow parallelism', () => {
  assert.equal(jobsConcurrency.maxConcurrentActivityTaskExecutions, 2)
  assert.equal(jobsConcurrency.maxConcurrentWorkflowTaskExecutions, 2)
  assert.equal(jobsConcurrency.maxConcurrentLocalActivityExecutions, 2)
})

test('canary probe queue is separate from the capped jobs queue', () => {
  assert.equal(typeof canaryProbeTaskQueue, 'string')
  assert.notEqual(canaryProbeTaskQueue, 'clungus-jobs')
  assert.notEqual(canaryProbeTaskQueue, 'clungus-chat')
})

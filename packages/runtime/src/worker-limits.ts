// Concurrency for the clungus-jobs worker. Excess work waits in Temporal
// instead of starting more inference and shell activities at once.
export const jobsConcurrency = {
  maxConcurrentActivityTaskExecutions: 2,
  maxConcurrentWorkflowTaskExecutions: 2,
  maxConcurrentLocalActivityExecutions: 2,
} as const

// The runtime canary runs here. A saturated jobs queue is expected under load,
// so the canary probe gets its own uncapped-lane task queue in the same process.
export const canaryProbeTaskQueue = 'clungus-jobs-probe'

import { patched, proxyActivities } from '@temporalio/workflow'
import { canaryProbeTaskQueue } from './worker-limits.js'

interface Probe {
  runtimeProbe(challenge:string): Promise<{challenge:string; revision:string; role:string}>
}

// Exercise both task queues and their database connections without model or Discord traffic.
export async function RuntimeCanary(challenge:string) {
  const probe = (taskQueue:string) => proxyActivities<Probe>({
    taskQueue,startToCloseTimeout:'5 seconds',scheduleToCloseTimeout:'20 seconds',retry:{maximumAttempts:1},
  }).runtimeProbe(challenge)
  const jobsQueue = patched('canary-jobs-probe-v1') ? canaryProbeTaskQueue : 'clungus-jobs'
  return Promise.all([probe('clungus-chat'),probe(jobsQueue)])
}

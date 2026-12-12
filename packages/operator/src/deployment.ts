import type { WorkerOptions } from '@temporalio/worker'

export function workerDeployment(): Pick<WorkerOptions, 'workerDeploymentOptions'> {
  const buildId = process.env.CLUNGUS_WORKER_BUILD_ID?.trim()
  const deployment = process.env.CLUNGUS_WORKER_DEPLOYMENT?.trim()
  if (!buildId) {
    if (deployment) throw new Error('Set CLUNGUS_WORKER_BUILD_ID for the named worker deployment')
    return {}
  }
  return {
    workerDeploymentOptions: {
      version: { deploymentName: deployment || 'clungus', buildId },
      useWorkerVersioning: true,
      defaultVersioningBehavior: 'PINNED',
    },
  }
}

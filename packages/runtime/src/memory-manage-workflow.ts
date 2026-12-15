import { proxyActivities } from '@temporalio/workflow'
import type { MemoryManageRequest, MemoryManageResult } from './memory.js'

const { manageMemories } = proxyActivities<{
  manageMemories(request: MemoryManageRequest): Promise<MemoryManageResult>
}>({
  taskQueue: 'clungus-jobs',
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
})

export function ManageMemories(request: MemoryManageRequest): Promise<MemoryManageResult> {
  return manageMemories(request)
}

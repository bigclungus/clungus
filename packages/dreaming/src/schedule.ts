import { ScheduleAlreadyRunning, type Client } from '@temporalio/client'

export async function ensureDreamSchedule(client: Client): Promise<void> {
  try {
    await client.schedule.create({
      scheduleId: 'clungus-dreams',
      spec: { intervals: [{ every: '6 hours' }] },
      action: { type: 'startWorkflow', workflowType: 'DreamWorkflow', taskQueue: 'clungus-jobs',
        workflowExecutionTimeout: '6 hours' },
      policies: { overlap: 'SKIP', catchupWindow: '6 hours' },
    })
  } catch (error) {
    // Multiple workers can register concurrently. Preserve operator pause/overrides.
    if (!(error instanceof ScheduleAlreadyRunning)) throw error
  }
}

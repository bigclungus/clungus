import { ScheduleAlreadyRunning, ScheduleActionStartWorkflow, type Client } from '@temporalio/client'

export async function ensureHaikuSchedule(client: Client): Promise<void> {
  try {
    await client.schedule.create({
      scheduleId: 'haiku-daily',
      spec: { calendars: [{ expression: '0 4 * * *', timezone: 'America/Los_Angeles' }] },
      action: { type: 'startWorkflow', workflowType: 'dailyHaikuWorkflow', taskQueue: 'clungus-jobs',
        workflowExecutionTimeout: '10 minutes' },
      policies: { overlap: 'SKIP', catchupWindow: '12 hours' },
    })
  } catch (error) {
    if (!(error instanceof ScheduleAlreadyRunning)) throw error
  }
}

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

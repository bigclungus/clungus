import { patched, proxyActivities, workflowInfo } from '@temporalio/workflow'
import { pacificDate } from '../../core/src/haiku.js'

interface HaikuActivities {
  generateHaiku(date?: string): Promise<string>
  publishHaiku(text: string, date?: string): Promise<string>
}
const legacy = proxyActivities<HaikuActivities>({ startToCloseTimeout: '5 minutes' })
const haiku = proxyActivities<HaikuActivities>({
  startToCloseTimeout: '3 minutes',
  scheduleToCloseTimeout: '8 minutes',
  heartbeatTimeout: '20 seconds',
  retry: {maximumAttempts: 3},
})

export interface DailyHaikuOptions {
  date?: string
}

export async function dailyHaikuWorkflow(options: DailyHaikuOptions = {}): Promise<string> {
  if (!patched('daily-haiku-bounded-run-v1')) {
    const text = await legacy.generateHaiku()
    return legacy.publishHaiku(text)
  }
  const date = options.date ?? pacificDate(workflowInfo().startTime)
  const text = await haiku.generateHaiku(date)
  return haiku.publishHaiku(text,date)
}

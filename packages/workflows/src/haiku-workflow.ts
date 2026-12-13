import { proxyActivities } from '@temporalio/workflow'

const haiku = proxyActivities<{
  generateHaiku(): Promise<string>
  publishHaiku(text: string): Promise<boolean>
}>({
  startToCloseTimeout: '5 minutes',
})

export interface DailyHaikuOptions {
  date?: string
}

export async function dailyHaikuWorkflow(options: DailyHaikuOptions = {}): Promise<string> {
  const text = await haiku.generateHaiku()
  await haiku.publishHaiku(text)
  return text
}
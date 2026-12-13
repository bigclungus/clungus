import { proxyActivities } from '@temporalio/workflow'

const worker=proxyActivities({
  startToCloseTimeout:'15 seconds',retry:{initialInterval:'1 second',maximumInterval:'4 seconds'},
})
export async function ScheduledReport() {
  return worker.runCommand({command:'refresh-report'})
}

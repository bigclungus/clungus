import { Client, ScheduleNotFoundError, WorkflowNotFoundError } from '@temporalio/client'

const short = (message?:string|null) => message?.replace(/\s+/g,' ').slice(0,500)

export async function inspectTemporal(client:Client,args:Record<string,unknown>):Promise<string> {
  const {scheduleId,workflowId}=args
  if ((scheduleId===undefined)===(workflowId===undefined) ||
      typeof (scheduleId??workflowId)!=='string' || !/^[\w./:-]{1,220}$/.test(String(scheduleId??workflowId)))
    return 'Supply one Temporal scheduleId or workflowId.'
  return client.connection.withDeadline(Date.now()+3200,async()=>{
    try {
      if (typeof workflowId==='string') return JSON.stringify(await inspectRun(client,workflowId))
      const d=await client.schedule.getHandle(scheduleId as string).describe()
      const entries=d.info.runningActions
      const last=entries.at(-1)??d.info.recentActions.at(-1)?.action
      let occurrence
      try { if(last) occurrence=await inspectRun(client,last.workflow.workflowId,last.workflow.firstExecutionRunId) }
      catch (error) {if (!(error instanceof WorkflowNotFoundError)) throw error}
      return JSON.stringify({scheduleId,paused:d.state.paused,timezone:d.spec.timezone||'UTC',
        nextRun:d.info.nextActionTimes[0],workflowType:d.action.workflowType,taskQueue:d.action.taskQueue,
        skippedOverlap:d.info.numActionsSkippedOverlap,activeRuns:entries.length,
        ...(last && {latestOccurrence:occurrence??{workflowId:last.workflow.workflowId,status:'History unavailable'}})})
    } catch (error) {
      if (error instanceof ScheduleNotFoundError || error instanceof WorkflowNotFoundError)
        return JSON.stringify({scheduleId,workflowId,status:'Not found in the configured Temporal namespace'})
      throw error
    }
  })
}

async function inspectRun(client:Client,workflowId:string,runId?:string) {
  const handle=client.workflow.getHandle(workflowId,runId),d=await handle.describe()
  const pending=d.raw.pendingActivities?.slice(0,8).map(a=>({
    activity:a.activityType?.name,attempt:a.attempt,lastFailure:short(a.lastFailure?.cause?.message??a.lastFailure?.message),
  }))
  let failure:string|undefined
  if (['FAILED','TIMED_OUT','TERMINATED'].includes(d.status.name)) {
    const result=(await client.connection.workflowService.getWorkflowExecutionHistory({
      namespace:client.options.namespace,execution:{workflowId,runId:d.runId},historyEventFilterType:2,
    })).history?.events?.at(-1)
    const f=result?.workflowExecutionFailedEventAttributes?.failure
    failure=short(f?.cause?.message??f?.message??result?.workflowExecutionTerminatedEventAttributes?.reason)
  }
  return {workflowId,runId:d.runId,status:d.status.name,workflowType:d.type,taskQueue:d.taskQueue,pending,failure}
}

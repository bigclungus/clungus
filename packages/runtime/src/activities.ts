import { Context } from '@temporalio/activity'
import type { Client } from '@temporalio/client'
import { jobStatusEvidence, readJobHistory, restoreArchivedContext } from './job-history.js'
import { ApplicationFailure } from '@temporalio/common'
import type { Pool } from 'pg'
import { inferOnBackend, ModelOutputError, type HarnessMessage, type InferenceTiming } from '../../harness/src/index.js'
import { InferenceConfigError } from '../../harness/src/backends.js'
import { createInferenceScheduler } from '../../harness/src/inference.js'
import { InferenceCapacityError, InferenceQuotaError } from '../../harness/src/provider-limits.js'
import { assertAllowed, ControlHold } from '../../operator/src/control.js'
import { runCommand, shellToolGuide } from '../../platform/src/commands.js'
import { runFileTool } from '../../platform/src/files.js'
import { readWorkspaceImage } from '../../platform/src/image-upload.js'
import { isFileTool } from '../../workflows/src/file-tools.js'
import type { Store } from '../../storage/src/index.js'
import type { Activities } from '../../workflows/src/activities.js'
import { editPersona, PersonaInputError, personaMessages, readPersona } from './persona.js'
import { readMemoryIndex } from './memory.js'
import { summarizeJobContext } from './job-compaction.js'
import { inspectTemporal } from './temporal-inspection.js'
import { craftChatAvailable, craftChatStep } from './clungcraft-chat.js'

function recentImages(messages: HarnessMessage[]) {
  const seen = new Set<string>()
  const selected = [...messages].reverse().map(message => {
    if (message.role !== 'tool' || !message.image) return message
    const { image, ...text } = message
    const key = JSON.stringify(image)
    if (seen.size >= 3 || seen.has(key)) return { ...text, content: text.content + ' (Pixels omitted from this earlier tool result.)' }
    seen.add(key)
    return message
  })
  return { messages: selected.reverse(), images: seen.size > 0 }
}

export function activitiesFor(
  kind: 'chat' | 'job', store: Store, control: Pool,
  schedule: ReturnType<typeof createInferenceScheduler>, shellChannels: string[], client?:Client,
): Activities {
  const shellGuide = shellToolGuide()
  async function shellRestriction(roomId: string) {
    if (process.env.CLUNGUS_ENABLE_SHELL !== 'true') return 'Shell execution is disabled on this worker.'
    const route = await control.query(
      "SELECT 1 FROM clungus_rooms WHERE room_id=$1 AND (route->>'channelId'=ANY($2) OR route->>'parentId'=ANY($2))",
      [roomId, shellChannels],
    )
    if (!route.rowCount) return 'Shell execution is disabled for this room.'
  }
  async function workspaceStep(roomId:string,operationId:string,name:string,args:Record<string,unknown>,jobId?:string,deadline?:number) {
    if (name !== 'shell' && !isFileTool(name)) return 'Tool unavailable in this context.'
    if (name === 'shell' && (typeof args.command !== 'string' || (args.cwd !== undefined && typeof args.cwd !== 'string')))
      return 'Supply command text and an optional working directory.'
    const restriction = await shellRestriction(roomId)
    if (restriction) return restriction
    try {
      await assertAllowed(control, roomId, jobId)
    } catch (error) {
      if (error instanceof ControlHold)
        throw ApplicationFailure.nonRetryable(error.message, error.state === 'paused' ? 'ControlPaused' : 'ControlStopped')
      throw error
    }
    const ctx=Context.current()
    const remaining=deadline===undefined ? undefined : Math.min(60_000,deadline-Date.now())
    if (remaining!==undefined && remaining<=0)
      return JSON.stringify({status:'failed',exitCode:null,output:'The foreground budget expired before this tool started.'})
    const signal=remaining===undefined ? ctx.cancellationSignal :
      AbortSignal.any([ctx.cancellationSignal,AbortSignal.timeout(remaining)])
    ctx.heartbeat()
    let latest:Buffer|undefined,totalBytes=0
    const heartbeat=setInterval(()=>ctx.heartbeat(latest && {
      operationId,totalBytes,outputTail:latest.subarray(-1200).toString('utf8')
    }),2000)
    try {
      const result=isFileTool(name) ? await runFileTool(name,args,operationId,signal) :
        await runCommand({operationId,command:args.command as string,cwd:args.cwd as string|undefined},
          signal,(tail,size)=>{latest=tail;totalBytes=size})
      ctx.cancellationSignal.throwIfAborted()
      if (result.status==='unknown') throw new Error(result.output)
      return JSON.stringify(result)
    } finally {clearInterval(heartbeat)}
  }
  async function attachDiscordImage(roomId:string, jobId:string|undefined, operationId:string, args:Record<string,unknown>) {
    const restriction = await shellRestriction(roomId)
    if (restriction) return restriction
    try {
      await assertAllowed(control, roomId, jobId)
    } catch (error) {
      if (error instanceof ControlHold)
        throw ApplicationFailure.nonRetryable(error.message, error.state === 'paused' ? 'ControlPaused' : 'ControlStopped')
      throw error
    }
    const caption = args.text === undefined ? '' : args.text
    if (typeof caption !== 'string' || caption.length > 2000 || (caption.length > 0 && !caption.trim()))
      return 'Supply a caption of up to 2000 characters, or omit it.'
    const { seq, messageId } = args
    if (seq !== undefined && messageId !== undefined) return 'Choose either seq or messageId for a reply target.'
    if (seq !== undefined && !(typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 && seq <= 2147483647))
      return 'Use a positive room sequence number.'
    if (messageId !== undefined && !(typeof messageId === 'string' && /^[1-9][0-9]{0,19}$/.test(messageId)))
      return 'Use a Discord message ID string.'
    let replyToId: string | undefined
    if (seq !== undefined || messageId !== undefined) {
      const resolved = await store.resolveReplyTarget(roomId, {
        seq: seq === undefined ? undefined : seq as number,
        messageId: messageId === undefined ? undefined : messageId as string,
      })
      if (!resolved) return 'No matching Discord message in this room.'
      replyToId = resolved
    }
    const workspace = process.env.CLUNGUS_WORKSPACE
    if (!workspace) return 'Workspace tools are disabled on this worker.'
    let image
    try {
      image = readWorkspaceImage(workspace, args.path)
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not read the image file.'
    }
    const outcome = await store.queueImage(roomId, operationId, caption.trim(), image,
      {...(replyToId && {replyToId}), ...(jobId && {jobId})})
    return outcome === 'duplicate'
      ? `Attachment was already queued for Discord: ${image.name}.`
      : `Attachment queued for Discord: ${image.name} (${image.mimeType}, ${image.data.byteLength} bytes).`
  }
  return {
    foregroundTool:({roomId,operationId,name,args,deadline})=>kind==='chat' && Number.isSafeInteger(deadline)
      ? workspaceStep(roomId,operationId,name,args,undefined,deadline) : Promise.resolve('Tool unavailable in this context.'),
    restoreJobContext:(roomId,jobId)=>restoreArchivedContext(control,roomId,jobId),
    async compactJobContext(input) {
      const ctx=Context.current()
      const heartbeat=setInterval(()=>ctx.heartbeat(),5000)
      try {
        return await summarizeJobContext(input,schedule,ctx.cancellationSignal)
      } finally {clearInterval(heartbeat)}
    },
    async loadRoom(roomId) {
      const room=await store.loadRoom(roomId)
      if (kind!=='chat' || !client || !room.isGuild) return room
      const live = room.events.some(event => {
        const meta = event.metadata as Record<string, unknown> | undefined
        return event.kind==='inbound' && !meta?.recoveredFromDiscord && !meta?.recoveryBatch && !meta?.recoveryContextOnly
      })
      const consoleEnabled = process.env.CLUNGCRAFT_CONSOLE_ENABLED === 'true'
      if (!(live || consoleEnabled) || !await craftChatAvailable(control, roomId)) return room
      return {...room, ...(live && {craftChat:true}), ...(consoleEnabled && {craftConsole:true})}
    },
    finishTurn: input => store.finishTurn(input),
    resolveReplyTarget: (roomId, target) => store.resolveReplyTarget(roomId, target),
    jobState: input => store.jobState(input),
    rejectJobGuidance: (roomId,jobId,id,reason) => store.rejectJobGuidance(roomId,jobId,id,reason),
    lookupJob: (roomId,jobId,latestAttempt) => store.lookupJob(roomId,jobId,latestAttempt),
    loadJobContext: (roomId, jobId) => store.loadJobContext(roomId, jobId),
    async loadJobMemory(roomId, jobId) {
      const memory = await store.loadJobMemory(roomId, jobId)
      if (kind === 'job' && process.env.CLUNGCRAFT_CONSOLE_ENABLED === 'true' &&
          await craftChatAvailable(control, roomId)) return {...memory, craftConsole:true}
      return memory
    },
    async modelStep(input) {
      const ctx = Context.current()
      const started = Date.now()
      let admitted: number | undefined
      let endpoint: string | undefined
      let outcome = 'completed'
      let memory: ReturnType<typeof readMemoryIndex> | undefined
      const requests: InferenceTiming[] = []
      const heartbeat = setInterval(() => ctx.heartbeat(), 5000)
      try {
        const { messages, images } = recentImages(input.messages)
        memory = kind === 'chat' && input.purpose ? undefined : readMemoryIndex()
        const workspaceRoom = kind === 'job' ? input.jobRoomId : (input.foregroundRoomId ?? input.attachmentRoomId)
        const workspaceTools = workspaceRoom !== undefined && input.tools.some(t => t.name === 'shell' || isFileTool(t.name) || t.name === 'inspect_temporal' || t.name === 'attach_image')
        const restriction = workspaceTools ? await shellRestriction(workspaceRoom) : undefined
        return await schedule(kind, ctx.cancellationSignal, async (backend, signal) => {
          admitted = Date.now()
          endpoint = backend.id
          const prefix = kind === 'chat' && input.purpose && input.purpose !== 'background_acknowledgement' ? [] : personaMessages(await readPersona(), {endpoint:backend.id,requestedModel:backend.model.id},
            kind === 'job' ? {workspace:restriction ? undefined : process.env.CLUNGUS_WORKSPACE, shellGuide:restriction ? undefined : shellGuide,
              fileTools:!restriction && input.tools.some(t=>isFileTool(t.name))} : undefined, memory)
          if (restriction) prefix.push({ role: 'system', content: restriction + (kind==='job'
            ? ' If the objective requires shell access, report this blocker and finish the job.'
            : ' Jobs obey the same room shell permissions. If the request requires workspace access, report the blocker.') })
          if (kind==='chat' && !restriction && input.tools.some(t=>t.name==='shell'||isFileTool(t.name)))
            prefix.push({role:'system',content:'Chat can use Bash and file tools in the same workspace as jobs. Start known long work as a background job. '+shellGuide})
          const layout = input.roomLayout
          return inferOnBackend(backend, {
            ...input, kind, tools: restriction ? input.tools.filter(t => t.name !== 'shell' && t.name !== 'inspect_temporal' && t.name !== 'attach_image' && !isFileTool(t.name)) : input.tools,
            messages: [...prefix, ...messages],
            ...(layout && {roomLayout: {...layout, stateIndex: layout.stateIndex + prefix.length, pinnedEnd: layout.pinnedEnd + prefix.length}}),
          }, signal, async image => {
            const { rows } = await control.query<{ mime_type: string; data: Buffer }>(
              'SELECT mime_type,data FROM clungus_discord_images WHERE room_id=$1 AND seq=$2 AND attachment_id=$3',
              [image.roomId, image.seq, image.attachmentId])
            if (!rows[0]) throw new ModelOutputError('The Discord attachment is no longer available.')
            return { type: 'image', mimeType: rows[0].mime_type, data: rows[0].data.toString('base64') }
          }, request => requests.push(request))
        }, images, {configuredRoute: input.configuredRoute === true})
      } catch (error) {
        outcome = error instanceof Error ? error.constructor.name : 'error'
        if (error instanceof InferenceCapacityError)
          throw ApplicationFailure.nonRetryable(error.message, 'InferenceCapacity', {retryAfterMs: error.retryAfterMs, reason: error.reason})
        if (error instanceof InferenceQuotaError)
          throw ApplicationFailure.nonRetryable(error.message, 'InferenceQuota')
        if (error instanceof ModelOutputError || error instanceof InferenceConfigError)
          throw ApplicationFailure.nonRetryable(error.message, error.constructor.name)
        throw error
      } finally {
        clearInterval(heartbeat)
        const ended = Date.now()
        console.info(JSON.stringify({event:'inference_step',kind,workflow:ctx.info.workflowExecution?.workflowId,
          activity:ctx.info.activityId,attempt:ctx.info.attempt,round:input.round,purpose:input.purpose,endpoint,outcome,requests,
          memoryRevision:memory?.revision,memoryBytes:memory ? Buffer.byteLength(memory.text) : 0,
          workerWaitMs:(admitted ?? ended)-started,modelServiceMs:admitted === undefined ? 0 : ended-admitted}))
      }
    },
    async toolStep({ roomId, jobId, operationId, name, args }) {
      if (name==='clungcraft') {
        if (kind!=='chat' || jobId!==undefined || !client) return 'Tool unavailable in this context.'
        return craftChatStep(client,control,roomId,args)
      }
      if (name==='inspect_temporal' && kind==='job' && jobId && client) {
        const restriction=await shellRestriction(roomId)
        if (restriction) return restriction
        await assertAllowed(control,roomId,jobId)
        return inspectTemporal(client,args)
      }
      if (name === 'read_job_history' && kind === 'job' && jobId) {
        if ('jobId' in args && args.jobId !== jobId) return 'Only this job’s work log is accessible.'
        if (!client) throw new Error('Job history service unavailable.')
        return readJobHistory(client,control,jobId,args)
      }
      if ((name === 'job_status' || name === 'read_job_history') && kind === 'chat' && !jobId) {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) return 'Supply a job ID from the room job list.'
        const job = await store.lookupJob(roomId,args.jobId)
        if (!job) return 'No matching job in this room or linked to this thread.'
        if (name === 'job_status') {
          const evidence = client ? await jobStatusEvidence(client,control,job.jobId,!['running','waiting'].includes(job.status)) : {}
          return JSON.stringify({...job,...evidence})
        }
        if (!client) throw new Error('Job history service unavailable.')
        return readJobHistory(client,control,job.jobId,args)
      }
      if (name === 'post_thread_update' && kind === 'job' && jobId) {
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) return 'Supply an update between 1 and 2000 characters.'
        await assertAllowed(control,roomId,jobId)
        return store.queueJobThreadUpdate(roomId,jobId,operationId,args.text)
      }
      if (name === 'attach_image') {
        return attachDiscordImage(roomId, jobId, operationId, args)
      }
      if (name === 'send_update') {
        if (jobId) return 'Chat handles public updates. Continue working and return the outcome to the room.'
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) return 'Supply an update between 1 and 2000 characters.'
        await assertAllowed(control, roomId, jobId)
        await store.queueUpdate(roomId, operationId, args.text)
        return 'Update queued for this room. That text is already your public response. Continue the work, then share a new result or call stay_silent.'
      }
      const sourceRoom = typeof args.roomId === 'string' ? args.roomId : undefined
      if (name === 'edit_persona' && kind === 'chat' && !jobId) {
        if (typeof args.expectedRevision !== 'string' || typeof args.text !== 'string') return 'Supply expectedRevision and text.'
        if (!await store.isSharedPersonaSource(roomId)) return 'Shared voice edits require an admitted public Discord channel or its public thread. Keep this conversation local.'
        await assertAllowed(control, roomId)
        try {
          return JSON.stringify(await editPersona({operationId, expectedRevision: args.expectedRevision, text: args.text}))
        } catch (error) {
          if (error instanceof PersonaInputError) return error.message
          throw error
        }
      }
      if (name === 'read_around') {
        const {seq,radius} = args
        if (!Number.isSafeInteger(seq) || Number(seq) < 1 || (radius !== undefined && (!Number.isSafeInteger(radius) || Number(radius) < 0))) return 'Supply a positive event sequence and an optional nonnegative radius.'
        return store.readAround(roomId, Number(seq), radius as number | undefined, sourceRoom)
      }
      if (name === 'read_history') {
        const before = args.before
        const offset = args.offset
        if (before !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1))
          return 'Supply a positive integer history cursor.'
        if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0))
          return 'Supply a nonnegative page offset.'
        return store.readHistory(roomId, before as number | undefined, offset as number | undefined, sourceRoom)
      }
      if (name === 'search_history' && typeof args.query === 'string')
        return store.searchHistory(roomId, args.query, args.scope === 'group' ? 'group' : 'room')
      if (kind !== 'job' || !jobId) return 'Tool unavailable in this context.'
      return workspaceStep(roomId,operationId,name,args,jobId)
    },
  }
}

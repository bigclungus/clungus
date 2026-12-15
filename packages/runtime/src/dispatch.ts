import type { Client } from '@temporalio/client'
import type { Route } from '../../core/src/types.js'
import { DiscordDeliveryError } from '../../discord/src/index.js'
import type { Store, OutboxItem, OutboxAttachment } from '../../storage/src/index.js'
import { conversationWorkflowId } from '../../workflows/src/protocol.js'

export async function dispatchOne(
  store: Store, client: Client,
  send: (route: Route, text: string, deliveryId: string, replyToId?: string, attachment?: OutboxAttachment) => Promise<string>,
  check: (roomId: string) => Promise<void>,
  kind: OutboxItem['kind'], chatQueue = 'clungus-chat',
): Promise<boolean> {
  const item = await store.claim(kind)
  if (!item) return false
  let attemptedSend = false
  let receipt: string | undefined
  try {
    if (item.kind === 'wake') {
      await client.workflow.signalWithStart('ConversationWorkflow', {
        workflowId: conversationWorkflowId(item.roomId), taskQueue: chatQueue,
        args: [{ roomId: item.roomId }], signal: 'wake', signalArgs: [],
      })
    } else {
      await check(item.roomId)
      attemptedSend = true
      receipt = await send(item.route, item.text, item.id, item.replyToId ?? undefined, item.attachment)
    }
  } catch (error) {
    const ambiguous = attemptedSend && (!(error instanceof DiscordDeliveryError) || error.ambiguous)
    const recorded = await store.fail(item, error instanceof Error ? error.message : String(error), ambiguous)
    if (recorded) console.error('Outbox dispatch failed', { id: item.id, kind: item.kind, ambiguous }, error)
    return true
  }
  // If this commit fails the send may already exist in Discord. Leave the lease
  // for reconciliation. In particular, never classify it as a rejected POST.
  await store.ack(item, receipt)
  return true
}

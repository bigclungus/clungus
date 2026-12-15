import { proxyActivities } from '@temporalio/workflow'
import type { EmojiSpriteRenderResult, EmojiSpriteRequest } from '../../discord/src/emoji-sprite.js'
import type { SaveEmojiSpriteRequest, SaveEmojiSpriteResult } from './emoji-sprite.js'

const { renderEmojiSprite } = proxyActivities<{
  renderEmojiSprite(request?: EmojiSpriteRequest): Promise<EmojiSpriteRenderResult>
}>({
  taskQueue: 'clungus-discord',
  startToCloseTimeout: '3 minutes',
  scheduleToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2 },
})

const { saveEmojiSprite } = proxyActivities<{
  saveEmojiSprite(request: SaveEmojiSpriteRequest): Promise<SaveEmojiSpriteResult>
}>({
  taskQueue: 'clungus-jobs',
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 3 },
})

export interface EmojiSpriteWorkflowOptions {
  guildId?: string
  fileName?: string
}

export interface EmojiSpriteWorkflowResult extends SaveEmojiSpriteResult {
  guildId: string
  count: number
  missing: number
  width: number
  height: number
}

export async function EmojiSpriteWorkflow(options: EmojiSpriteWorkflowOptions = {}): Promise<EmojiSpriteWorkflowResult> {
  const rendered = await renderEmojiSprite(options.guildId ? { guildId: options.guildId } : {})
  const saved = await saveEmojiSprite({
    pngBase64: rendered.pngBase64,
    ...(options.fileName && { fileName: options.fileName }),
  })
  return {
    ...saved,
    guildId: rendered.guildId,
    count: rendered.count,
    missing: rendered.missing,
    width: rendered.width,
    height: rendered.height,
  }
}

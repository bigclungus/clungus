import assert from 'node:assert/strict'
import test from 'node:test'
import {incoming} from '../../../dist/packages/discord/src/index.js'

const channel = {type: 0, id: '123', isThread: () => false}
const mentions = {users: new Map(), repliedUser: null}

function message(overrides) {
  return {
    id: '999', author: {bot: false, id: '42', displayName: 'Jaboostin'},
    webhookId: null, system: false, content: '', type: 0,
    channel, channelId: '123', guildId: '1008814210144292894',
    member: {displayName: 'Jaboostin'}, mentions,
    reference: null, messageSnapshots: new Map(),
    attachments: [],
    createdAt: new Date('2026-12-14T05:32:05.028Z'),
    ...overrides,
  }
}

test('a forward is ingested with its snapshot text instead of an empty body', () => {
  const body = 'This is real: real punchy.'
  const forwarded = message({
    reference: {type: 1, messageId: '888'},
    messageSnapshots: new Map([['888', {
      content: body, author: {displayName: 'Centronias'}, attachments: [],
    }]]),
  })
  const ingested = incoming(forwarded, new Set(['123']), '424242')
  assert.ok(ingested.content.length > 0)
  assert.match(ingested.content, /This is real: real punchy\./)
  assert.match(ingested.content, /Centronias/)
})

test('forwarded attachments are named when a snapshot has no text', () => {
  const forwarded = message({
    reference: {type: 1, messageId: '888'},
    messageSnapshots: new Map([['888', {
      content: '', author: null,
      attachments: [{id: '1', name: 'build.log'}],
    }]]),
  })
  const ingested = incoming(forwarded, new Set(['123']), '424242')
  assert.match(ingested.content, /build\.log/)
})

test('ordinary messages keep their own content unchanged', () => {
  const plain = message({content: 'hello there'})
  assert.equal(incoming(plain, new Set(['123']), '424242').content, 'hello there')
})

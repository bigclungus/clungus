import assert from 'node:assert/strict'
import test from 'node:test'
import { MessagePayload } from 'discord.js'
import { outboundMessageOptions } from '../../../dist/packages/discord/src/index.js'

const target = { client: { options: {} }, messages: { resolveId: id => id }, author: { id: '1' } }

test('image replies build a Discord multipart payload with caption and reply target', async () => {
  const data = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const options = outboundMessageOptions('Here is the diagram.', '123456789012345678', '987654321098765432',
    { name: 'diagram.svg', mimeType: 'image/svg+xml', data })
  assert.deepEqual(options.files, [{ attachment: data, name: 'diagram.svg' }])
  const payload = MessagePayload.create(target, options)
  await payload.resolveFiles()
  payload.resolveBody()
  assert.equal(payload.body.content, 'Here is the diagram.')
  assert.equal(payload.body.nonce, '123456789012345678')
  assert.equal(payload.body.enforce_nonce, true)
  assert.equal(payload.body.message_reference.message_id, '987654321098765432')
  assert.equal(payload.body.attachments.length, 1)
  assert.equal(payload.body.attachments[0].id, '0')
  assert.equal(payload.files.length, 1)
  assert.equal(payload.files[0].name, 'diagram.svg')
  assert.ok(payload.files[0].data.equals(data))
})

test('image-only replies omit content and keep ordinary text replies unchanged', async () => {
  const data = Buffer.from('89504e470d0a1a0a00000000', 'hex')
  const imageOnly = outboundMessageOptions('', '123456789012345678', undefined,
    { name: 'pixel.png', mimeType: 'image/png', data })
  assert.equal('content' in imageOnly, false)
  assert.equal(imageOnly.files[0].name, 'pixel.png')
  assert.equal(imageOnly.reply, undefined)
  const textOnly = outboundMessageOptions('plain reply', '123456789012345679', '987654321098765432')
  assert.equal(textOnly.content, 'plain reply')
  assert.equal(textOnly.files, undefined)
  assert.deepEqual(textOnly.reply, { messageReference: '987654321098765432', failIfNotExists: true })
})

import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { saveEmojiSpriteFile } from '../../../dist/packages/runtime/src/emoji-sprite.js'

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('0000000d49484452000000010000000108060000001f15c489', 'hex'),
  Buffer.from('0000000049454e44ae426082', 'hex'),
])

test('emoji sprite saves atomically in the workspace and validates input', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'clungus-emoji-save-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const saved = await saveEmojiSpriteFile({ pngBase64: png.toString('base64'), fileName: 'emoji-sprite.png' }, workspace)
  assert.equal(saved.path, join(workspace, 'emoji-sprite.png'))
  assert.equal(saved.fileName, 'emoji-sprite.png')
  assert.equal(saved.bytes, png.byteLength)
  assert.match(saved.sha256, /^[a-f0-9]{64}$/)
  assert.ok((await readFile(saved.path)).equals(png))
  assert.deepEqual(await readdir(workspace), ['emoji-sprite.png'])

  const replaced = await saveEmojiSpriteFile({ pngBase64: png.toString('base64') }, workspace)
  assert.equal(replaced.fileName, 'emoji-sprite.png')
  assert.deepEqual(await readdir(workspace), ['emoji-sprite.png'])

  await assert.rejects(() => saveEmojiSpriteFile({ pngBase64: png.toString('base64'), fileName: '../escape.png' }, workspace), /simple PNG filename/)
  await assert.rejects(() => saveEmojiSpriteFile({ pngBase64: png.toString('base64'), fileName: 'sheet.txt' }, workspace), /simple PNG filename/)
  await assert.rejects(() => saveEmojiSpriteFile({ pngBase64: '' }, workspace), /base64/)
  await assert.rejects(() => saveEmojiSpriteFile({ pngBase64: Buffer.from('not a png').toString('base64') }, workspace), /not a PNG/)
  assert.deepEqual(await readdir(workspace), ['emoji-sprite.png'])
})

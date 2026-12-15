import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { imageMimeType, validateImageBytes } from '../../../dist/packages/core/src/image-upload.js'
import { readWorkspaceImage } from '../../../dist/packages/platform/src/image-upload.js'

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex')

test('image mime detection and byte validation reject unsupported or mislabeled files', () => {
  assert.equal(imageMimeType('drawing.SVG'), 'image/svg+xml')
  assert.equal(imageMimeType('photo.png'), 'image/png')
  assert.equal(imageMimeType('photo.jpeg'), 'image/jpeg')
  assert.equal(imageMimeType('photo.jpg'), 'image/jpeg')
  assert.equal(imageMimeType('anim.gif'), 'image/gif')
  assert.equal(imageMimeType('pic.webp'), 'image/webp')
  assert.equal(imageMimeType('notes.txt'), undefined)
  assert.doesNotThrow(() => validateImageBytes('image/svg+xml', Buffer.from(svg)))
  assert.doesNotThrow(() => validateImageBytes('image/png', png))
  assert.throws(() => validateImageBytes('image/png', Buffer.from(svg)), /not a PNG/)
  assert.throws(() => validateImageBytes('image/svg+xml', Buffer.from('<html></html>')), /not an SVG/)
  assert.throws(() => validateImageBytes('image/webp', Buffer.from('RIFF0000NOPE')), /not a WebP/)
})

test('workspace image validation keeps paths inside the workspace and verifies content', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'clungus-image-upload-'))
  const root = join(parent, 'work')
  const outside = join(parent, 'outside')
  await mkdir(join(root, 'art'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(root, 'art', 'diagram.svg'), svg)
  await writeFile(join(root, 'art', 'pixel.png'), png)
  await writeFile(join(root, 'art', 'notes.txt'), 'plain text')
  await writeFile(join(root, 'art', 'fake.png'), svg)
  await writeFile(join(outside, 'secret.png'), png)
  if (process.platform !== 'win32') await symlink(join(outside, 'secret.png'), join(root, 'escape.png'))
  t.after(() => rm(parent, { recursive: true, force: true }))

  const image = readWorkspaceImage(root, 'art/diagram.svg')
  assert.equal(image.name, 'diagram.svg')
  assert.equal(image.mimeType, 'image/svg+xml')
  assert.equal(image.data.toString(), svg)
  assert.equal(readWorkspaceImage(root, 'art/pixel.png').mimeType, 'image/png')

  assert.throws(() => readWorkspaceImage(root, ''), /Supply a workspace image path/)
  assert.throws(() => readWorkspaceImage(root, '../outside/secret.png'), /inside the workspace/)
  assert.throws(() => readWorkspaceImage(root, '/etc/passwd'), /inside the workspace/)
  assert.throws(() => readWorkspaceImage(root, 'missing.png'), /not found/)
  assert.throws(() => readWorkspaceImage(root, 'art/notes.txt'), /SVG, PNG, JPEG, GIF or WebP/)
  assert.throws(() => readWorkspaceImage(root, 'art/fake.png'), /not a PNG/)
  if (process.platform !== 'win32') assert.throws(() => readWorkspaceImage(root, 'escape.png'), /inside the workspace/)
})

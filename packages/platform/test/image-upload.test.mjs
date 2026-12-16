import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { imageMimeType, validateImageBytes } from '../../../dist/packages/core/src/image-upload.js'
import { rasterizeSvg, readWorkspaceImage } from '../../../dist/packages/platform/src/image-upload.js'

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="#2f7d4f"/></svg>'
const png = rasterizeSvg(Buffer.from(svg))

test('image mime detection and byte validation reject unsupported or mislabeled files', () => {
  assert.equal(imageMimeType('drawing.SVG'), 'image/svg+xml')
  assert.equal(imageMimeType('photo.png'), 'image/png')
  assert.equal(imageMimeType('photo.jpeg'), 'image/jpeg')
  assert.equal(imageMimeType('photo.jpg'), 'image/jpeg')
  assert.equal(imageMimeType('anim.gif'), 'image/gif')
  assert.equal(imageMimeType('pic.webp'), 'image/webp')
  assert.equal(imageMimeType('clip.webm'), 'video/webm')
  assert.equal(imageMimeType('notes.txt'), undefined)
  assert.doesNotThrow(() => validateImageBytes('image/svg+xml', Buffer.from(svg)))
  assert.doesNotThrow(() => validateImageBytes('image/png', png))
  assert.throws(() => validateImageBytes('image/png', Buffer.from('89504e470d0a1a0a', 'hex')), /incomplete|header/)
  assert.throws(() => validateImageBytes('image/png', Buffer.from(svg)), /not a PNG/)
  assert.throws(() => validateImageBytes('image/svg+xml', Buffer.from('<html></html>')), /not an SVG/)
  assert.throws(() => validateImageBytes('image/webp', Buffer.from('RIFF0000NOPE')), /not a WebP/)
  const webm = Buffer.concat([Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d', 'hex'), Buffer.alloc(40)])
  assert.doesNotThrow(() => validateImageBytes('video/webm', webm))
  assert.throws(() => validateImageBytes('video/webm', Buffer.from('not a webm video at all, really not one')), /not a WebM/)
})

test('workspace image validation converts SVG to a rendered PNG and keeps paths inside the workspace', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'clungus-image-upload-'))
  const root = join(parent, 'work')
  const outside = join(parent, 'outside')
  await mkdir(join(root, 'art'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(root, 'art', 'diagram.svg'), svg)
  await writeFile(join(root, 'art', 'pixel.png'), png)
  await writeFile(join(root, 'art', 'huge.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="9000" height="10"></svg>')
  await writeFile(join(root, 'art', 'broken.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>')
  await writeFile(join(root, 'art', 'notes.txt'), 'plain text')
  await writeFile(join(root, 'art', 'fake.png'), svg)
  await writeFile(join(outside, 'secret.png'), png)
  if (process.platform !== 'win32') await symlink(join(outside, 'secret.png'), join(root, 'escape.png'))
  t.after(() => rm(parent, { recursive: true, force: true }))

  const image = readWorkspaceImage(root, 'art/diagram.svg')
  assert.equal(image.name, 'diagram.png')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(image.data.readUInt32BE(16), 24)
  assert.equal(image.data.readUInt32BE(20), 16)
  assert.doesNotThrow(() => validateImageBytes('image/png', image.data))
  assert.equal(readWorkspaceImage(root, 'art/pixel.png').mimeType, 'image/png')

  assert.throws(() => readWorkspaceImage(root, ''), /Supply a workspace image path/)
  assert.throws(() => readWorkspaceImage(root, '../outside/secret.png'), /inside the workspace/)
  assert.throws(() => readWorkspaceImage(root, '/etc/passwd'), /inside the workspace/)
  assert.throws(() => readWorkspaceImage(root, 'missing.png'), /not found/)
  assert.throws(() => readWorkspaceImage(root, 'art/notes.txt'), /SVG, PNG, JPEG, GIF, WebP or WebM/)
  assert.throws(() => readWorkspaceImage(root, 'art/fake.png'), /not a PNG/)
  assert.throws(() => readWorkspaceImage(root, 'art/huge.svg'), /too large to rasterize/)
  assert.throws(() => readWorkspaceImage(root, 'art/broken.svg'), /Could not render SVG to PNG/)
  if (process.platform !== 'win32') assert.throws(() => readWorkspaceImage(root, 'escape.png'), /inside the workspace/)
})

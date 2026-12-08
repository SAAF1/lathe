import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readPhotoFile, readPhotoIndex } from '../scripts/flow/component-photo-files.mjs'

test('the photo store requires a digest name, a contained regular file, and matching frame provenance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-photo-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canvas = join(root, 'canvas'), directory = join(canvas, 'component-previews')
  await mkdir(directory, { recursive: true })
  const image = 'a'.repeat(64) + '.webp'
  const outside = join(root, 'outside')
  await writeFile(outside, 'outside')
  await writeFile(join(directory, image), 'inside')
  assert.deepEqual(await readPhotoFile(canvas, image), await readFile(join(directory, image)))
  assert.equal(await readPhotoFile(canvas, 'badge.webp'), null)
  const other = 'b'.repeat(64) + '.webp'
  await symlink(outside, join(directory, other))
  assert.equal(await readPhotoFile(canvas, other), null)
  await rename(directory, join(root, 'relocated'))
  await symlink(join(root, 'relocated'), directory)
  assert.equal(await readPhotoFile(canvas, image), null)

  await writeFile(join(canvas, 'component-previews.json'), JSON.stringify([{ image, width: 100, height: 32,
    source: 'ui/Badge.jsx', componentName: 'Badge', frameId: 'frame-1', frameLabel: 'Before', route: '/before' }]))
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ frames: [{ id: 'frame-1', route: '/after', label: 'After' }] }))
  assert.equal((await readPhotoIndex(canvas)).size, 0)
})

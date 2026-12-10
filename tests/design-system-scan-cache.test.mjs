import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildDesignSystemSheet } from '../scripts/flow/design-system-verdicts.mjs'
import { createReviewApi } from '../scripts/flow/review-api.mjs'

test('the design-system source scan is cached until app files change; verdicts and comments are always fresh', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scan-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app'), canvas = join(root, 'canvas')
  await mkdir(join(app, 'src/components/ui'), { recursive: true })
  await mkdir(canvas)
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(app, 'src/components/ui/button.tsx'), 'export const Button = props => <span {...props} />')
  const page = join(app, 'src/Home.tsx')
  await writeFile(page, "import { Button } from './components/ui/button'\nexport const Home = () => <Button />")
  let scans = 0
  const api = createReviewApi(canvas, async () => [], app, {
    attachPreviews: async sheet => sheet,
    buildSheet: (...args) => { scans++; return buildDesignSystemSheet(...args) },
  })
  async function call(route, body) {
    let result
    const response = { writeHead() {}, end(text) { result = JSON.parse(text) } }
    const request = body
      ? Object.assign([Buffer.from(JSON.stringify(body))], { method: 'POST', headers: { origin: 'http://x', 'content-type': 'application/json' } })
      : { method: 'GET', headers: {} }
    await api(request, response, 'http://x', route, new URL('http://x/' + route))
    assert.equal(result.ok, true, result.error)
    return result.value
  }
  const button = sheet => sheet.sections.flatMap(section => section.items).find(item => item.name === 'Button')

  const first = await call('api/design-system')
  await call('api/design-system')
  assert.equal(scans, 1, 'a repeat read reuses the scan')
  const id = button(first).id
  const voted = await call('api/design-system/verdict', { targetType: 'item', targetId: id, bucket: 'use' })
  assert.equal(button(voted).bucket, 'use')
  await call('api/design-system/comment', { targetId: id, text: 'Keep this one' })
  const reread = await call('api/design-system')
  assert.equal(button(reread).bucket, 'use', 'the cached scan carries the new verdict')
  assert.equal(reread.threads[id].at(-1).text, 'Keep this one')
  assert.equal(scans, 1, 'verdicts and comments do not re-scan sources')

  await writeFile(page, "import { Button } from './components/ui/button'\nexport const Home = () => <><Button /><Button /></>")
  await utimes(page, new Date(), new Date(Date.now() + 5000))
  const edited = await call('api/design-system')
  assert.equal(scans, 2, 'a source edit invalidates the scan')
  assert.equal(button(edited).uses, 2)
  assert.equal(button(edited).bucket, 'use')
  await writeFile(join(app, 'src/Other.tsx'), "import { Button } from './components/ui/button'\nexport const Other = () => <Button />")
  assert.equal(button(await call('api/design-system')).uses, 3, 'a new file invalidates the scan')
  assert.equal(scans, 3)
})

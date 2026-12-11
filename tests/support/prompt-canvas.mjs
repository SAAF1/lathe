import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// A disposable canvas with two screens for the voice drop-box tests.
export async function makeTempCanvas(root) {
  const canvasDir = join(root, 'canvas')
  await mkdir(canvasDir, { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), JSON.stringify({ version: 1 }))
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({ frames: [{ id: 'frame-1', label: 'Inbox', route: '/' }] }))
  for (const [id, label, created] of [['var-a', 'Compact Header', 1000], ['var-b', 'Ticket details', 2000]]) {
    await mkdir(join(canvasDir, 'variants', id), { recursive: true })
    await writeFile(join(canvasDir, 'variants', id, 'frame.json'), JSON.stringify({
      id, anchor: 'frame-1', label, route: '/', section: 'Header', created,
    }))
  }
  return canvasDir
}

// Appends a synthetic review-trail gesture with an explicit timestamp.
export async function appendGesture(canvasDir, at, fields) {
  const event = { eventId: randomUUID(), at: new Date(at).toISOString(), ...fields }
  await appendFile(join(canvasDir, 'review-marks.jsonl'), JSON.stringify(event) + '\n')
  return event
}

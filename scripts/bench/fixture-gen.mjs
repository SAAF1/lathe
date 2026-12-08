// Builds a schema-valid disposable canvas fixture on disk for performance testing.
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { journalStamp, snapshotJournalKey } from '../flow/canvas-preview.mjs'
import { buildOverviewAtlas, generatePairedPools, writeRealisticApp } from './app-fixture.mjs'
import { buildSketches, measureTree, pickExactFlags, writeVariantEditDb, writeVariantReviewFiles } from './fixture-metadata.mjs'

const exec = promisify(execFile)

function buildVariantPlan(profile) {
  const total = profile.variants
  const flowTarget = Math.round(total * profile.flowShare)
  const noteFlags = pickExactFlags(total, profile.notesRatio, 0)
  const editFlags = pickExactFlags(total, profile.editsRatio, 1)
  const markFlags = pickExactFlags(total, profile.marksRatio, 2)
  const items = []
  const owners = []
  const now = Date.now()
  let idx = 0

  let flowIndex = 0
  while (idx < flowTarget) {
    const stepsCount = Math.min(profile.flowSteps, flowTarget - idx)
    const sectionIdx = flowIndex % profile.sections
    const ownerId = `flow-${++flowIndex}`
    const anchor = `frame-${(sectionIdx % profile.flowFrames) + 1}`
    const section = `Section ${sectionIdx + 1}`
    const steps = []
    for (let s = 0; s < stepsCount; s++) {
      const key = `step-${s + 1}`
      const id = `${ownerId}~${key}`
      const entry = {
        id, ownerId, stepKey: key, anchor, section,
        label: `Flow ${flowIndex} step ${s + 1}`,
        route: `/screen-${(idx % Math.min(12, profile.flowFrames)) + 1}`,
        ...(noteFlags[idx] ? { note: `Review layout density on variant ${idx + 1}` } : {}),
        hasEdit: editFlags[idx],
        hasMark: markFlags[idx],
        captured: true,
        created: now - (total - idx) * 1000,
      }
      steps.push({ key, label: entry.label, route: entry.route, ...(entry.note ? { note: entry.note } : {}) })
      items.push(entry)
      idx++
    }
    owners.push({ id: ownerId, anchor, label: section, route: steps[0].route, section, steps, created: now - (total - idx) * 1000 })
  }

  let standaloneIndex = 0
  while (idx < total) {
    const sectionIdx = standaloneIndex % profile.sections
    const ownerId = `variant-${++standaloneIndex}`
    const anchor = `frame-${(sectionIdx % profile.flowFrames) + 1}`
    const section = `Section ${sectionIdx + 1}`
    const entry = {
      id: ownerId, ownerId, stepKey: null, anchor, section,
      label: `Option ${standaloneIndex}`,
      route: `/screen-${(idx % Math.min(12, profile.flowFrames)) + 1}`,
      ...(noteFlags[idx] ? { note: `Exploration ${standaloneIndex} for ${section}` } : {}),
      hasEdit: editFlags[idx],
      hasMark: markFlags[idx],
      captured: true,
      created: now - (total - idx) * 1000,
    }
    items.push(entry)
    owners.push({ id: ownerId, anchor, label: entry.label, route: entry.route, section, ...(entry.note ? { note: entry.note } : {}), created: entry.created })
    idx++
  }

  for (let u = 0; u < profile.uncapturedCount && u < items.length; u++) {
    items[items.length - 1 - u].captured = false
  }
  return { items, owners }
}

export async function generateFixture(browser, profile) {
  const startedAt = performance.now()
  const root = await mkdtemp(join(tmpdir(), `inspector-bench-${profile.name}-`))
  try {
    const appDir = join(root, 'app')
    const canvasDir = join(root, 'canvas')
    const variantsDir = join(canvasDir, 'variants')
    const previewAssetsDir = join(canvasDir, 'variant-previews')
    await Promise.all([
      mkdir(appDir, { recursive: true }),
      mkdir(variantsDir, { recursive: true }),
      mkdir(previewAssetsDir, { recursive: true }),
    ])

    const { width, height } = profile.viewport
    const frames = Array.from({ length: profile.flowFrames }, (_, i) => ({
      id: `frame-${i + 1}`,
      label: `Screen ${i + 1}`,
      route: `/screen-${i + 1}`,
      heading: `Screen ${i + 1}`,
      steps: [],
      checkpoint: [],
      image: `frame-${i + 1}-desktop.webp`,
      thumb: `frame-${i + 1}-thumb.webp`,
    }))
    const connections = frames.slice(1).map((frame, i) => ({ from: frames[i].id, to: frame.id, observed: true }))
    await writeRealisticApp(appDir, { routes: frames, domBlocks: profile.domBlocksPerApp, variantSeed: 0 })

    // Distinct 3-tier flow previews: 2x sharp -> 1x fixed -> 640px thumb from one scene.
    const flowPool = await generatePairedPools(browser, {
      count: frames.length, prefix: 'Flow', identical: profile.identical,
      tiers: [
        { name: 'sharp', width: width * 2, height: height * 2, quality: 0.84 },
        { name: 'fixed', width, height, quality: 0.86 },
        { name: 'thumb', width: 640, height: 400, quality: 0.82 },
      ],
    })
    const previewsJson = {}
    await Promise.all(frames.map(async (frame, i) => {
      const assets = flowPool[profile.identical ? 0 : i]
      const sharpFile = `${frame.id}-desktop-2x.webp`
      previewsJson[frame.id] = { desktop: { fixed: frame.image, sharp: sharpFile } }
      await Promise.all([
        writeFile(join(canvasDir, frame.thumb), assets.thumb.bytes),
        writeFile(join(canvasDir, frame.image), assets.fixed.bytes),
        writeFile(join(canvasDir, sharpFile), assets.sharp.bytes),
      ])
    }))

    // Match production captureContext DPR 2 content box ((width-4)*2 x (height-4)*2)
    // and downsample small (256x160) from the exact same rendered scene.
    const { items, owners } = buildVariantPlan(profile)
    const capturedItems = items.filter(item => item.captured)
    const sharpW = (width - 4) * 2
    const sharpH = (height - 4) * 2
    const variantPool = await generatePairedPools(browser, {
      count: capturedItems.length, prefix: 'Variant', identical: profile.identical,
      tiers: [
        { name: 'sharp', width: sharpW, height: sharpH, quality: 0.82 },
        { name: 'small', width: 256, height: 160, quality: 0.86 },
      ],
    })

    const writtenDigests = new Set()
    const writeUniqueWebp = async asset => {
      if (writtenDigests.has(asset.digest)) return
      writtenDigests.add(asset.digest)
      await writeFile(join(previewAssetsDir, asset.digest + '.webp'), asset.bytes)
    }
    await Promise.all(variantPool.flatMap(entry => [writeUniqueWebp(entry.small), writeUniqueWebp(entry.sharp)]))

    const templateBuild = join(root, 'variant-template')
    await writeRealisticApp(templateBuild, { routes: frames, domBlocks: profile.domBlocksPerApp, variantSeed: 1 })
    for (let i = 0; i < owners.length; i += 24) {
      await Promise.all(owners.slice(i, i + 24).map(async owner => {
        const ownerDir = join(variantsDir, owner.id)
        await mkdir(ownerDir, { recursive: true })
        await cp(templateBuild, join(ownerDir, 'preview'), { recursive: true })
        if (owner.steps) {
          await Promise.all(owner.steps.map(step => mkdir(join(ownerDir, 'steps', step.key), { recursive: true })))
        }
        await writeFile(join(ownerDir, 'frame.json'), JSON.stringify(owner))
      }))
    }

    const variantPreviews = {}
    const smallDigests = []
    let capturedIdx = 0
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const storeDir = item.stepKey ? join(variantsDir, item.ownerId, 'steps', item.stepKey) : join(variantsDir, item.ownerId)
      const editStatus = item.hasEdit ? writeVariantEditDb(storeDir, item.route) : { revision: 0, hasEdits: false, fingerprint: null }
      let sharpDigest = null
      if (item.captured) {
        const assets = variantPool[profile.identical ? 0 : capturedIdx++]
        sharpDigest = assets.sharp.digest
        smallDigests.push(assets.small.digest)
        const record = {
          route: item.route, width, height,
          revision: editStatus.revision, fingerprint: editStatus.fingerprint,
          background: i % 5 === 0 ? 'rgb(17, 22, 34)' : 'rgb(246, 248, 251)',
          small: assets.small.digest, sharp: assets.sharp.digest,
        }
        const stamp = journalStamp(storeDir)
        if (stamp) {
          record.hasEdits = editStatus.hasEdits
          record.journalKey = snapshotJournalKey(item.id, stamp, editStatus)
        }
        variantPreviews[item.id] = record
      }
      if (item.hasMark) await writeVariantReviewFiles(storeDir, item, i, sharpDigest)
    }

    // Match prepare-variant-previews.mjs + workspace.mjs overview threshold (>= 32 variants).
    const overview = items.length >= 32 && smallDigests.length ? await buildOverviewAtlas(browser, previewAssetsDir, smallDigests) : null
    // Review and sketch filtering use JSON.stringify([anchor, section]) without "section:" prefix.
    const reviewSectionKeys = [...new Set(items.map(item => JSON.stringify([item.anchor, item.section])))]
    const mapJson = {
      origin: 'http://127.0.0.1:5000',
      projectName: `Bench ${profile.name}`,
      viewport: profile.viewport,
      variantGroupsPerRow: Math.max(4, Math.ceil(Math.sqrt(profile.sections))),
      frames,
      connections,
    }
    await Promise.all([
      writeFile(join(canvasDir, 'canvas-project.json'), JSON.stringify({ version: 1 })),
      writeFile(join(canvasDir, 'map.json'), JSON.stringify(mapJson)),
      writeFile(join(canvasDir, 'previews.json'), JSON.stringify(previewsJson)),
      writeFile(join(canvasDir, 'variant-previews.json'), JSON.stringify(variantPreviews)),
      writeFile(join(canvasDir, 'sketches.json'), JSON.stringify(buildSketches(profile.sketches, reviewSectionKeys))),
    ])

    const disk = await measureTree(canvasDir)
    const generateMs = performance.now() - startedAt
    let archive = null
    if (profile.archive) {
      const zipPath = join(root, 'export.zip')
      const unpackDir = join(root, 'unpacked')
      const tExport = performance.now()
      await exec(process.execPath, ['scripts/flow/canvas.mjs', 'export', canvasDir, zipPath, appDir])
      const exportMs = performance.now() - tExport
      const zipBytes = (await stat(zipPath)).size
      const tImport = performance.now()
      await exec(process.execPath, ['scripts/flow/canvas.mjs', 'import', zipPath, unpackDir])
      const importMs = performance.now() - tImport
      const unpacked = await measureTree(unpackDir)
      archive = {
        zipBytes, exportMs, importMs,
        unpackedFiles: unpacked.fileCount, unpackedBytes: unpacked.totalBytes,
        omitsPreviewCacheAndSketches: true,
      }
    }

    return {
      root, appDir, canvasDir, frames, items, owners,
      sampleSnapshot: variantPool[0] ? { small: variantPool[0].small.digest, sharp: variantPool[0].sharp.digest } : null,
      overviewSheets: new Set(overview?.sheets ?? []),
      storage: {
        generateMs,
        fileCount: disk.fileCount,
        totalBytes: disk.totalBytes,
        uniqueWebpCount: writtenDigests.size,
        variantSharpDimensions: `${sharpW}x${sharpH}`,
        atlasSheets: overview?.sheets.length ?? 0,
        notesCount: items.filter(item => Boolean(item.note)).length,
        editsCount: items.filter(item => item.hasEdit).length,
        marksCount: items.filter(item => item.hasMark).length,
        uncapturedCount: items.filter(item => !item.captured).length,
        standaloneOwners: owners.filter(owner => !owner.steps).length,
        flowOwners: owners.filter(owner => Boolean(owner.steps)).length,
        archive,
      },
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

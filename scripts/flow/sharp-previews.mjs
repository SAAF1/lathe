const nearViewport = 360
const maxImages = 8
const maxDecodedBytes = 64 * 1024 * 1024
const maxCacheBytes = 96 * 1024 * 1024
const maxConcurrent = 2

export function restoreStandardPreview(card) {
  if (!card.sharpImage) return
  card.sharpImage.replaceWith(card.image)
  card.sharpImage = null
  card.updatePreviewState()
}

export function createSharpPreviews(cards) {
  const requests = new Map()
  const failed = new WeakMap()
  const decodedCache = new Map()
  const queue = []
  let cachedBytes = 0
  let inFlight = 0
  let frozen = false

  function imageBytes(card, file) {
    const w = card.imageWidth || card.image.width
    const h = card.imageHeight || card.image.height
    return w * h * (/-2x\.webp$/.test(file) ? 16 : 4)
  }

  function keyOf(card, file) {
    return file + (card.rev ? '?v=' + card.rev : '')
  }

  function rememberDecoded(key, image, bytes) {
    const existing = decodedCache.get(key)
    if (existing) {
      cachedBytes -= existing.bytes
      decodedCache.delete(key)
    }
    decodedCache.set(key, { image, bytes })
    cachedBytes += bytes
    while (cachedBytes > maxCacheBytes && decodedCache.size > 1) {
      const [oldestFile, oldest] = decodedCache.entries().next().value
      decodedCache.delete(oldestFile)
      cachedBytes -= oldest.bytes
    }
  }

  function clear(card) {
    const request = requests.get(card)
    requests.delete(card)
    const idx = queue.findIndex(item => item.card === card)
    if (idx !== -1) queue.splice(idx, 1)
    restoreStandardPreview(card)
    if (request && !decodedCache.has(request.key)) request.image.removeAttribute('src')
  }

  function invalidate(card) {
    clear(card)
    failed.delete(card)
    const names = [card.file, card.midFile, card.sharpFile].filter(Boolean)
    for (const [key, entry] of [...decodedCache]) {
      const bare = key.split('?')[0]
      if (names.includes(bare)) {
        decodedCache.delete(key)
        cachedBytes -= entry.bytes
      }
    }
  }

  function applyImage(card, image) {
    image.width = card.imageWidth || card.image.width
    image.height = card.imageHeight || card.image.height
    const target = card.sharpImage || card.image
    if (target !== image) target.replaceWith(image)
    card.sharpImage = image
    card.updatePreviewState()
  }

  function startDecode(card, file, bytes) {
    const key = keyOf(card, file)
    if (!file || requests.get(card)?.key === key || !card.button.isConnected) return
    const startRev = card.rev
    const w = card.imageWidth || card.image.width
    const h = card.imageHeight || card.image.height
    const image = new Image(w, h)
    image.alt = ''
    image.decoding = 'async'
    image.src = './' + key
    const request = { file, key, image, ready: false }
    requests.set(card, request)
    inFlight++
    void image.decode().then(() => {
      if (card.rev !== startRev) return
      rememberDecoded(key, image, bytes)
      if (requests.get(card) !== request || !card.button.isConnected) return
      request.ready = true
      if (!frozen) applyImage(card, image)
    }).catch(() => {
      if (requests.get(card) !== request || card.rev !== startRev) return
      failed.set(card, file)
      if (!frozen) clear(card)
      else requests.delete(card)
    }).finally(() => {
      inFlight--
      drain()
    })
  }

  function drain() {
    while (!frozen && inFlight < maxConcurrent && queue.length) {
      const { card, file, bytes } = queue.shift()
      if (requests.get(card)?.key !== keyOf(card, file) && card.button.isConnected) startDecode(card, file, bytes)
    }
  }

  function chooseTargetFile(card, density, currentFile) {
    const displayedWidth = (card.imageWidth || card.width) * density
    const hasMid = Boolean(card.midFile && card.file !== card.midFile && failed.get(card) !== card.midFile)
    const hasSharp = Boolean(card.sharpFile && card.file !== card.sharpFile && failed.get(card) !== card.sharpFile)
    if (hasMid) {
      // 3-tier ladder for thumb-backed cards: thumb (~640px) -> 1x (~1440px) -> 2x (~2880px).
      if (hasSharp && (displayedWidth >= 1550 || (currentFile === card.sharpFile && displayedWidth >= 1350))) {
        return card.sharpFile
      }
      if (displayedWidth >= 720 || (currentFile && displayedWidth >= 600)) {
        return card.midFile
      }
      return null
    }
    if (!hasSharp) return null
    // 2-tier ladder for 1x-backed cards (no separate thumbnail): preserve existing 0.73 / 0.60 hysteresis.
    if (density >= .73 || (currentFile === card.sharpFile && density >= .6)) return card.sharpFile
    return null
  }

  function load(card, file, bytes) {
    const key = keyOf(card, file)
    const existing = requests.get(card)
    if (existing?.key === key) {
      if (existing.ready && card.sharpImage !== existing.image) applyImage(card, existing.image)
      return
    }
    const cached = decodedCache.get(key)
    if (cached && cached.image.complete && cached.image.naturalWidth > 0 && (!cached.image.isConnected || card.sharpImage === cached.image)) {
      rememberDecoded(key, cached.image, cached.bytes)
      requests.set(card, { file, key, image: cached.image, ready: true })
      applyImage(card, cached.image)
      return
    }
    if (inFlight < maxConcurrent) startDecode(card, file, bytes)
    else queue.push({ card, file, bytes })
  }

  let warming = false

  function warmNearby(expanded, camera, width, height, activeId = null) {
    if (!expanded || frozen || warming || inFlight > 0) return
    const candidates = []
    for (const card of cards.values()) {
      if (!card.button.isConnected || card.id === activeId) continue
      const file = card.midFile
      if (!file || file === card.file || decodedCache.has(keyOf(card, file)) || failed.get(card) === file) continue
      const w = card.imageWidth || card.width
      const h = card.imageHeight || card.image.height
      const left = camera.x + card.x * camera.scale
      const top = camera.y + (card.y + card.labelHeight) * camera.scale
      const right = left + w * camera.scale
      const bottom = top + h * camera.scale
      if (right < -width || left > width * 2 || bottom < -height || top > height * 2) continue
      const cx = (left + right) / 2 - width / 2
      const cy = (top + bottom) / 2 - height / 2
      candidates.push({ card, file, dist: cx * cx + cy * cy, bytes: imageBytes(card, file) })
    }
    if (!candidates.length) return
    candidates.sort((a, b) => a.dist - b.dist)
    const next = candidates[0]
    if (cachedBytes + next.bytes > maxCacheBytes) return
    warming = true
    const startRev = next.card.rev
    const key = keyOf(next.card, next.file)
    const w = next.card.imageWidth || next.card.image.width
    const h = next.card.imageHeight || next.card.image.height
    const image = new Image(w, h)
    image.alt = ''
    image.decoding = 'async'
    image.src = './' + key
    void image.decode().then(() => {
      if (next.card.rev === startRev) rememberDecoded(key, image, next.bytes)
    }).catch(() => {
      if (next.card.rev === startRev) failed.set(next.card, next.file)
    }).finally(() => {
      warming = false
      if (!frozen) setTimeout(() => warmNearby(expanded, camera, width, height, activeId), 30)
    })
  }

  function update(expanded, camera, width, height, leadX = 0, leadY = 0, freezeDom = false, activeId = null, cachedOnly = false) {
    frozen = freezeDom
    if (freezeDom) return
    const density = camera.scale * window.devicePixelRatio
    const candidates = []
    if (expanded) {
      for (const card of cards.values()) {
        if (!card.button.isConnected || card.id === activeId) continue
        const currentFile = requests.get(card)?.file
        const targetFile = chooseTargetFile(card, density, currentFile)
        if (!targetFile) continue
        const w = card.imageWidth || card.width
        const h = card.imageHeight || card.image.height
        const left = camera.x + card.x * camera.scale
        const top = camera.y + (card.y + card.labelHeight) * camera.scale
        const right = left + w * camera.scale
        const bottom = top + h * camera.scale
        const inView = !(right < -nearViewport || left > width + nearViewport ||
          bottom < -nearViewport || top > height + nearViewport)
        const ahead = Boolean(leadX || leadY) && !(right + leadX < -nearViewport || left + leadX > width + nearViewport ||
          bottom + leadY < -nearViewport || top + leadY > height + nearViewport)
        if (!inView && !ahead) continue
        const visibleWidth = Math.max(0, Math.min(right, width) - Math.max(left, 0))
        const visibleHeight = Math.max(0, Math.min(bottom, height) - Math.max(top, 0))
        const area = visibleWidth * visibleHeight
        candidates.push({ card, file: targetFile, tier: area > 0 ? 2 : ahead ? 1 : 0, area, bytes: imageBytes(card, targetFile) })
      }
    }
    candidates.sort((a, b) => b.tier - a.tier || b.area - a.area)
    const wanted = new Map()
    let bytes = 0
    for (const candidate of candidates) {
      if (wanted.size === maxImages) break
      if (bytes + candidate.bytes > maxDecodedBytes) continue
      wanted.set(candidate.card, candidate)
      bytes += candidate.bytes
    }
    if (cachedOnly) {
      for (const { card, file } of wanted.values()) {
        const key = keyOf(card, file)
        const cached = decodedCache.get(key)
        if (cached && cached.image.complete && cached.image.naturalWidth > 0 && (!cached.image.isConnected || card.sharpImage === cached.image)) {
          rememberDecoded(key, cached.image, cached.bytes)
          requests.set(card, { file, key, image: cached.image, ready: true })
          applyImage(card, cached.image)
        }
      }
      return
    }
    for (const [card, request] of requests) {
      const target = wanted.get(card)
      if (!target) clear(card)
      else if (request.key !== keyOf(card, target.file) && !decodedCache.has(keyOf(card, target.file))) {
        // Keep current image visible while the next tier decodes cleanly.
        if (!request.ready) clear(card)
      }
    }
    queue.length = 0
    for (const { card, file, bytes: itemBytes } of wanted.values()) {
      load(card, file, itemBytes)
    }
    drain()
  }

  update.warmNearby = warmNearby
  update.invalidate = invalidate
  return update
}

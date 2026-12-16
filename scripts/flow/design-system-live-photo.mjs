// One photo card at a time turns into its live component, in place: Command-click reopens the photo's
// app frame in a hidden same-origin iframe, replays its steps, finds the same instance by the capture
// locator, then crops the live page to that component at the photo's exact size. The card's footprint
// never changes. The Inspector, Undo and the journal are the app's own (shared with File view).
import { inspectPhotoRoots } from './component-photo-roots.mjs'
import { inspectLiveFrameTarget, provenance, restoreAppInspector } from './design-system-frames.mjs'
import { applyFrameTheme } from './frame-theme.mjs'
import { frameLiveAllowed, replayFrame } from './replay.mjs'

const ui = window.LocalhostInspector
const rim = 16
const matchTimeoutMs = 2500
const screenshotOnly = frame => frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
const twoFrames = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
const pause = ms => new Promise(done => setTimeout(done, ms))
const blocksIn = nodes => nodes.flatMap(node => node.matches?.('.ds-photo[data-photo-item-id]')
  ? [node] : [...(node.querySelectorAll?.('.ds-photo[data-photo-item-id]') ?? [])])

// Centers target inside the app as capture did. scrollIntoView also scrolls same-origin parents, so every
// scroller around the iframe (the sheet stage, the page) is put back where it was.
function centerInApp(iframe, target) {
  const saved = []
  for (let node = iframe.parentElement; node; node = node.parentElement ?? node.getRootNode().host) {
    saved.push([node, node.scrollLeft, node.scrollTop])
  }
  target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
  for (const [node, left, top] of saved) {
    if (node.scrollLeft !== left) node.scrollLeft = left
    if (node.scrollTop !== top) node.scrollTop = top
  }
}

export function createLivePhoto({ dock, frames = [], viewport, enabled = false, replayPolicy = {}, findItem, layers }) {
  const size = { width: viewport?.width || 1440, height: viewport?.height || 900 }
  const edited = new Set()
  const notes = new Map()
  let active = null
  let tickets = 0

  const cardOf = block => block.closest('.ds-frame')
  function setChip(block, text) {
    const chip = cardOf(block)?.querySelector('.ds-provenance')
    if (chip) { chip.textContent = text; chip.title = text }
  }
  function showNote(block, text) {
    let note = block.querySelector('.ds-photo-note')
    if (!text) { note?.remove(); return }
    if (!note) {
      note = ui.element('p', 'ds-photo-note')
      note.setAttribute('role', 'status')
      block.append(note)
    }
    note.textContent = text
  }
  function setNote(block, id, text) {
    if (text) notes.set(id, text)
    else notes.delete(id)
    showNote(block, text)
  }

  // Marks a block live: the photo hides behind a same-size live slot, with Close live beside Seen on.
  // Pin card and block widths so a longer provenance chip or action row never shifts neighboring cards.
  function present(state) {
    const { block, item } = state, card = cardOf(block)
    state.img = block.querySelector('img')
    state.img.hidden = true
    block.style.width = state.blockWidth + 'px'
    if (card && state.cardWidth) card.style.width = state.cardWidth + 'px'
    block.dataset.live = ''
    card?.toggleAttribute('data-live-photo', true)
    setChip(block, 'Live in app · ' + item.preview.frameLabel)
    const link = block.querySelector('.ds-uses')
    const close = ui.element('button', 'ds-uses ds-photo-close', 'Close live')
    close.type = 'button'
    close.setAttribute('aria-label', 'Close live ' + item.name)
    close.onclick = event => { event.stopPropagation(); closeLive() }
    if (link) {
      const actions = ui.element('div', 'ds-photo-actions')
      link.before(actions)
      actions.append(link, close)
      state.actions = actions
    } else block.append(close)
    state.close = close
  }

  function restoreBlock(state) {
    const { block, id } = state, card = cardOf(block)
    if (state.img) state.img.hidden = false
    if (state.actions) {
      const link = state.actions.querySelector('.ds-uses:not(.ds-photo-close)')
      if (link) state.actions.before(link)
      state.actions.remove()
      state.actions = null
    }
    state.close?.remove()
    block.style.width = ''
    if (card) card.style.width = ''
    delete block.dataset.live
    block.removeAttribute('aria-busy')
    card?.removeAttribute('data-live-photo')
    setChip(block, edited.has(id) ? 'Edited since photo' : provenance.capture)
  }

  // Tears the live card down to its photo, the app's Inspector back in the dock and the board tree back.
  function closeLive(note) {
    const state = active
    if (!state) return
    active = null
    state.observer?.disconnect()
    state.win?.removeEventListener('scroll', state.sync, true)
    const host = dock.firstElementChild
    const otherSpecimen = host?.dataset.specimenInspector && host !== state.iframe._specimenHost
    state.wrap.remove()
    restoreBlock(state)
    // The card's Inspector died with its iframe; never leave it in the dock.
    if (host && host === state.iframe._specimenHost) host.remove()
    if (!otherSpecimen) restoreAppInspector(dock)
    layers?.clearComponentLayers()
    if (note) setNote(state.block, state.id, note)
  }

  function sync() {
    const state = active
    if (!state?.root?.isConnected) return
    const rect = state.root.getBoundingClientRect()
    // Keep grown edits (e.g. Button Size -> large) unclipped inside the card width without shifting neighbors.
    const nextW = Math.min(state.blockWidth, Math.max(state.liveWidth, Math.round(rect.width * state.scale)))
    state.crop.style.width = nextW + 2 * rim + 'px'
    state.iframe.style.transform = `translate(${-rect.x * state.scale + rim}px, ${-rect.y * state.scale + rim}px) scale(${state.scale})`
  }

  // Maps a screen point over the crop (including its rim) into the app and selects there, never outside
  // the matched component.
  function selectAt(clientX, clientY) {
    const { iframe, doc, root } = active, box = iframe.getBoundingClientRect()
    const hit = doc.elementFromPoint((clientX - box.left) / (box.width / iframe.offsetWidth),
      (clientY - box.top) / (box.height / iframe.offsetHeight))
    return selectNode(hit && root.contains(hit) ? hit : root)
  }

  function selectNode(node) {
    const state = active
    if (!state) return false
    if (!layers?.showingComponent) showLayers(state)
    return inspectLiveFrameTarget(state.iframe, node, dock, { onMounted: () => trackEdits(state) })
  }

  // A saved journal write or component-prop change from this card means the photo is out of date.
  function trackEdits(state) {
    const win = state.win, send = win.phaseABridge
    if (typeof send !== 'function') return
    win.phaseABridge = async message => {
      const result = await send(message)
      const write = Number.isSafeInteger(message?.expectedRevision) || message?.type === 'applyComponentProp'
      if (write && !(message.type === 'applyComponentProp' && result?.applied === false)) edited.add(state.id)
      return result
    }
  }

  function showLayers(state) {
    layers?.showComponentLayers({ label: state.item.name, getDocument: () => state.doc, getRoot: () => state.root,
      selectNode: node => active === state && selectNode(node),
      componentFor: node => (node === state.root ? state.item.name : ui.registeredComponentName?.(node)) || null,
      onBack: () => layers.clearComponentLayers() })
  }

  async function matchTarget(iframe, doc, win, preview, current) {
    const locator = preview.locator, deadline = performance.now() + matchTimeoutMs
    let centered = null
    while (current()) {
      const matches = inspectPhotoRoots(doc, win).candidates
        .filter(c => c.locator.matchKind === locator.matchKind && c.locator.key === locator.key)
      const candidate = matches.length === locator.total ? matches[locator.index] : null
      if (candidate) {
        if (centered !== candidate.target) {
          centerInApp(iframe, candidate.target)
          centered = candidate.target
          await twoFrames()
          if (!current()) return null
        }
        const rect = candidate.target.getBoundingClientRect()
        const shownH = candidate.isPortalPanel ? Math.min(rect.height, 512) : rect.height
        if (candidate.locator.textHash === locator.textHash &&
            Math.abs(rect.width - preview.width) <= 16 && Math.abs(shownH - preview.height) <= 8) return candidate
      }
      if (performance.now() >= deadline) return null
      await pause(120)
    }
    return null
  }

  async function activate(block, item, clientX, clientY) {
    closeLive()
    const id = item.id, preview = item.preview
    setNote(block, id, null)
    const frame = frames.find(entry => entry.id === preview.frameId)
    if (!frame || screenshotOnly(frame) || !frameLiveAllowed(frame, replayPolicy)) return setNote(block, id, 'Static screenshot only')
    if (!preview.locator) return setNote(block, id, 'Recapture to inspect live')
    const img = block.querySelector('img'), width = img?.offsetWidth, height = img?.offsetHeight
    if (!width || !height || !preview.width || !preview.height) return
    const ticket = ++tickets
    // Tall photos (> 256px) are letterboxed by object-fit: contain; fit both axes so the whole component aligns.
    const scale = Math.max(Math.min(width / preview.width, height / preview.height), 0.01)
    const liveWidth = Math.round(preview.width * scale), liveHeight = Math.round(preview.height * scale)
    const wrap = ui.element('div', 'ds-live-photo')
    wrap.dataset.loading = ''
    Object.assign(wrap.style, { width: width + 'px', height: height + 'px' })
    const crop = ui.element('div', 'ds-live-crop')
    Object.assign(crop.style, { top: Math.round((height - liveHeight) / 2) - rim + 'px',
      width: liveWidth + 2 * rim + 'px', height: liveHeight + 2 * rim + 'px' })
    const iframe = Object.assign(ui.element('iframe', 'ds-live-iframe'), {
      title: 'Live ' + item.name + ' on ' + preview.frameLabel, name: 'li-frame-theme:light', tabIndex: -1 })
    Object.assign(iframe.style, { width: size.width + 'px', height: size.height + 'px' })
    crop.append(iframe)
    wrap.append(crop)
    img.after(wrap)
    block.setAttribute('aria-busy', 'true')
    setChip(block, 'Opening live…')
    const state = active = { id, item, block, wrap, crop, iframe, scale, liveWidth, sync,
      blockWidth: block.offsetWidth, cardWidth: cardOf(block)?.offsetWidth ?? 0 }
    const current = () => active === state && ticket === tickets
    iframe.addEventListener('load', () => {
      if (!current()) return
      // A slow subresource finishing after activation fires load on the same document; only a real reload closes.
      if (state.ready) {
        if (iframe.contentDocument !== state.doc) closeLive('Reloaded — returned to photo')
      } else applyFrameTheme(iframe.contentDocument, 'light')
    })
    iframe.src = new URL(frame.route, location.origin).href
    try { await replayFrame(iframe, frame, current) } catch {
      if (current()) closeLive('Live page unavailable')
      return
    }
    if (!current()) return
    const doc = iframe.contentDocument, win = iframe.contentWindow
    const match = await matchTarget(iframe, doc, win, preview, current)
    if (!current()) return
    if (!match) return closeLive('Changed since its photo')
    Object.assign(state, { doc, win, root: match.target, ready: true })
    sync()
    delete wrap.dataset.loading
    block.removeAttribute('aria-busy')
    present(state)
    state.observer = new win.ResizeObserver(sync)
    state.observer.observe(match.target)
    state.observer.observe(doc.documentElement)
    win.addEventListener('scroll', sync, true)
    showLayers(state)
    selectAt(clientX, clientY)
  }

  return {
    get active() { return active?.ready ? active.id : null },
    close: closeLive,
    // Command-click: inside the live crop it selects in the component; on a photo it goes live.
    handleClick(event) {
      if (!(event.metaKey || event.ctrlKey) || event.target?.closest?.('button, a, input, select, textarea')) return false
      if (active?.ready && active.wrap.isConnected) {
        const box = active.crop.getBoundingClientRect()
        if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) {
          selectAt(event.clientX, event.clientY)
          return true
        }
      }
      const block = event.target?.closest?.('.ds-photo[data-photo-item-id]')
      const item = block && enabled && findItem(block.dataset.photoItemId)
      if (!item?.preview || item.preview.source !== 'capture' || block.dataset.live !== undefined) return false
      void activate(block, item, event.clientX, event.clientY)
      return true
    },
    // Called after a render adds the new boards and before the old ones leave: the live slot moves into
    // its rebuilt card without reloading. Without moveBefore the card returns to its photo instead.
    reattach(nodes) {
      const blocks = blocksIn(nodes)
      for (const block of blocks) {
        const id = block.dataset.photoItemId
        if (notes.has(id)) showNote(block, notes.get(id))
        if (edited.has(id) && id !== active?.id) setChip(block, 'Edited since photo')
      }
      const state = active
      if (!state) return
      const next = blocks.find(block => block.dataset.photoItemId === state.id)
      const img = next?.querySelector('img')
      if (!img) return closeLive()
      try {
        if (typeof next.moveBefore !== 'function') throw Error('moveBefore unavailable')
        next.moveBefore(state.wrap, img.nextSibling)
      } catch { return closeLive() }
      const previous = { ...state }
      state.block = next
      restoreBlock(previous)
      if (state.ready) present(state)
      else {
        next.setAttribute('aria-busy', 'true')
        setChip(next, 'Opening live…')
      }
    },
  }
}

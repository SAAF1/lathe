// biome-ignore-all lint/style/noExcessiveLinesPerFile: Keep the tab and floating feed lifecycle together with its message controls.
import { COMMENT_MAX, CORE_REACTIONS, REACTION_GLYPHS, REACTION_LABELS } from './variant-review-comment-box.mjs'

const SMILEY_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.5 9.5a3 3 0 0 0 5 0M6 6.5h.01M10 6.5h.01"/></svg>'
const TRASH_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5"/></svg>'

function formatRelativeTime(iso) {
  if (!iso) return ''
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 45_000) return 'just now'
  const mins = Math.floor(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

export function createFeedbackRail(dock, {
  editable, onFocusVariant, onHoverVariant, onHoverMark, onSelectMark,
  onUpdateMark, onDeleteMark, onReactComment, onDeleteComment, onComment, onSelectSketch, onHoverSketch, onTabActivated,
}) {
  const ui = window.LocalhostInspector
  const rail = ui.element('aside', 'vr-feedback-rail')
  rail.setAttribute('aria-label', 'Feedback')
  rail.setAttribute('slot', 'workspace-feedback')

  const feed = ui.element('div', 'vr-fb-feed')
  rail.append(feed)

  let wantTab = false, entries = [], canvasSketches = []
  let focusedVariantId = null, activeMarkId = null, openPickerKey = null, errorText = null
  let boundHost = null
  // The reply field under the selected mark survives re-renders so typed text is kept.
  let reply = null

  const isUiVisible = () => dock.hasAttribute('data-inspector-open')
  const isFloating = () => dock.hasAttribute('data-inspector-floating')
  const isFeedbackTab = () => dock.firstElementChild?.dataset.inspectorTab === 'feedback'
  const isVisible = () => (isUiVisible() || isFloating()) && isFeedbackTab()

  function selectFeedbackTab() {
    const host = dock.firstElementChild
    if (!host || host.dataset.inspectorTab === 'feedback') return
    host.dispatchEvent(new CustomEvent('select-workspace-tab', { detail: { tab: 'feedback' } }))
  }

  function syncVisibility() {
    if (isVisible() !== Boolean(feed.firstChild)) render()
  }

  function attachToHost() {
    const host = dock.firstElementChild
    if (!host) { syncVisibility(); return }
    if (rail.parentNode !== host) host.append(rail)
    if (boundHost !== host) {
      boundHost = host
      host.addEventListener('inspector-tab-change', event => {
        const tab = event.detail?.tab
        wantTab = tab === 'feedback'
        syncVisibility()
        if (wantTab) onTabActivated?.()
      })
    }
    if (wantTab && host.dataset.inspectorTab !== 'feedback') selectFeedbackTab()
    syncVisibility()
  }

  new MutationObserver(attachToHost).observe(dock, { childList: true, attributes: true, attributeFilter: ['data-inspector-open', 'data-inspector-floating'] })
  attachToHost()
  document.addEventListener('pointerdown', event => {
    if (openPickerKey && !event.target.closest('.vr-fb-react-pop, .vr-fb-act-react')) { openPickerKey = null; render() }
  }, true)

  function buildMessageRow({
    key, variantId, author, time, bodyText, callsign, markId,
    reactions = [], isChild = false, isActive = false, onReact, onDelete, onSelectCallsign,
  }) {
    const msg = ui.element('div', isChild ? 'vr-fb-msg is-child' : 'vr-fb-msg')
    msg.dataset.variantId = variantId
    if (markId) msg.dataset.markId = markId
    if (isActive) msg.dataset.active = 'true'
    if (openPickerKey === key) msg.dataset.pickerOpen = 'true'

    const roleClass = author.role === 'human' ? (author.initials === 'RV' || author.name === 'Reviewer' ? 'is-human' : 'is-peer') : 'is-agent'
    const av = ui.element('div', `vr-fb-av ${roleClass}`, author.initials || (author.role === 'human' ? 'U' : 'AI'))
    const content = ui.element('div', 'vr-fb-content')
    const meta = ui.element('div', 'vr-fb-meta')
    meta.append(ui.element('span', 'vr-fb-name', author.name))

    if (callsign && (markId || onSelectCallsign)) {
      const handleBtn = ui.element('button', 'vr-fb-handle', callsign)
      handleBtn.type = 'button'
      handleBtn.addEventListener('click', event => {
        event.stopPropagation()
        if (onSelectCallsign) onSelectCallsign()
        else onSelectMark?.(variantId, markId)
      })
      meta.append(handleBtn)
    }
    if (time) meta.append(ui.element('span', 'vr-fb-time', time))
    content.append(meta)
    if (bodyText) content.append(ui.element('p', 'vr-fb-body', bodyText))

    const emojiList = reactions.filter(r => REACTION_GLYPHS[r])
    if (emojiList.length) {
      const chips = ui.element('div', 'vr-fb-chips')
      for (const keyName of emojiList) {
        const chip = ui.element('button', 'vr-fb-chip')
        chip.type = 'button'
        chip.setAttribute('aria-label', REACTION_LABELS[keyName] || keyName)
        chip.append(ui.element('span', 'vr-emoji', REACTION_GLYPHS[keyName]))
        if (editable && onReact) chip.addEventListener('click', event => { event.stopPropagation(); onReact(keyName) })
        else chip.disabled = true
        chips.append(chip)
      }
      content.append(chips)
    }
    msg.append(av, content)

    if (editable && (onReact || onDelete)) {
      const acts = ui.element('div', 'vr-fb-acts')
      if (onReact) {
        const reactBtn = ui.element('button', 'vr-fb-act vr-fb-act-react')
        reactBtn.type = 'button'
        reactBtn.setAttribute('aria-label', 'React')
        reactBtn.setAttribute('aria-expanded', String(openPickerKey === key))
        reactBtn.innerHTML = SMILEY_SVG
        reactBtn.addEventListener('click', event => { event.stopPropagation(); openPickerKey = openPickerKey === key ? null : key; render() })
        acts.append(reactBtn)
      }
      if (onDelete) {
        const delBtn = ui.element('button', 'vr-fb-act vr-fb-act-del')
        delBtn.type = 'button'
        delBtn.setAttribute('aria-label', markId ? 'Delete mark' : 'Delete note')
        delBtn.innerHTML = TRASH_SVG
        delBtn.addEventListener('click', event => { event.stopPropagation(); openPickerKey = null; onDelete() })
        acts.append(delBtn)
      }
      msg.append(acts)
    }

    if (openPickerKey === key && editable && onReact) {
      const pop = ui.element('div', 'vr-fb-react-pop')
      pop.setAttribute('role', 'group')
      pop.setAttribute('aria-label', 'Choose reaction')
      for (const reaction of CORE_REACTIONS) {
        const btn = ui.element('button', 'vr-fb-pop-btn')
        btn.type = 'button'
        btn.setAttribute('aria-label', REACTION_LABELS[reaction])
        btn.setAttribute('aria-pressed', String(reactions.includes(reaction)))
        btn.append(ui.element('span', 'vr-emoji', REACTION_GLYPHS[reaction]))
        btn.addEventListener('click', event => { event.stopPropagation(); openPickerKey = null; onReact(reaction) })
        pop.append(btn)
      }
      msg.append(pop)
    }

    msg.addEventListener('pointerenter', () => {
      if (markId) onHoverMark?.(variantId, markId)
      else onHoverVariant?.(variantId)
    })
    msg.addEventListener('pointerleave', () => {
      if (markId) onHoverMark?.(variantId, null)
      else onHoverVariant?.(null)
    })
    msg.addEventListener('click', () => {
      if (markId) onSelectMark?.(variantId, markId)
      else onFocusVariant?.(variantId)
    })
    return msg
  }

  // Replies and new comments on an existing mark (also on a detached screen, which refuses new marks).
  function replyField(variantId, mark, parentId) {
    if (reply?.markId !== mark.id) {
      const form = ui.element('form', 'vr-fb-reply')
      const input = ui.element('input', 'vr-cb-input')
      input.type = 'text'
      input.maxLength = COMMENT_MAX
      input.placeholder = 'Reply…'
      input.autocomplete = 'off'
      const send = ui.element('button', 'vr-cb-send')
      send.type = 'submit'
      send.setAttribute('aria-label', 'Send reply')
      send.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"/></svg>'
      send.hidden = true
      input.addEventListener('input', () => { send.hidden = !input.value.trim() })
      form.append(input, send)
      reply = { markId: mark.id, form, input, send }
    }
    const { form, input, send } = reply
    input.setAttribute('aria-label', `Reply to ${mark.callsign || 'mark'}`)
    form.onsubmit = event => {
      event.preventDefault()
      const body = input.value.trim()
      if (!body) return
      input.value = ''
      send.hidden = true
      void Promise.resolve(onComment?.(variantId, { markId: mark.id, parentId, body })).catch(() => {
        if (!input.value) { input.value = body; send.hidden = false }
      })
    }
    return form
  }

  function renderVariantGroup(entry) {
    const group = ui.element('section', 'vr-fb-group')
    group.dataset.variantId = entry.id
    if (focusedVariantId === entry.id) group.dataset.focused = 'true'

    const heading = ui.element('button', 'vr-fb-group-title', entry.label)
    heading.type = 'button'
    heading.addEventListener('pointerenter', () => onHoverVariant?.(entry.id))
    heading.addEventListener('pointerleave', () => onHoverVariant?.(null))
    heading.addEventListener('click', () => onFocusVariant?.(entry.id))
    group.append(heading)
    if (entry.detached) group.append(ui.element('p', 'vr-fb-note', 'No longer in this map. Replies, reactions and deletes still work; new marks are off.'))
    if (entry.invalidMarks) {
      group.append(ui.element('p', 'vr-fb-note', 'Saved feedback for this screen could not be read.'))
      return group
    }

    const marks = entry.marks ?? []
    const marksById = new Map(marks.map(m => [m.id, m]))
    const comments = entry.comments ?? []
    const linkedMarkIds = new Set(comments.map(c => c.markId).filter(Boolean))
    const roots = comments.filter(c => !c.parentId)
    const repliesByParent = Map.groupBy(comments.filter(c => c.parentId), c => c.parentId)
    let count = 0

    for (const root of roots) {
      count++
      const replies = repliesByParent.get(root.id) ?? []
      const linkedMark = root.markId ? marksById.get(root.markId) : null
      const rootNode = buildMessageRow({
        key: `c:${root.id}`, variantId: entry.id,
        author: root.author ?? { name: 'Agent', role: 'agent', initials: 'AI' },
        time: formatRelativeTime(root.createdAt), bodyText: root.body,
        callsign: linkedMark?.callsign ?? null, markId: linkedMark?.id ?? null,
        reactions: root.reactions ?? [], isActive: Boolean(linkedMark && activeMarkId === linkedMark.id),
        onReact: reaction => onReactComment?.(entry.id, root.id, reaction),
        onDelete: () => onDeleteComment?.(entry.id, root.id),
      })
      if (replies.length) {
        const thread = ui.element('div', 'vr-fb-thread')
        const replyList = ui.element('div', 'vr-fb-replies')
        for (const reply of replies) {
          replyList.append(buildMessageRow({
            key: `c:${reply.id}`, variantId: entry.id,
            author: reply.author ?? { name: 'Reviewer', role: 'human', initials: 'RV' },
            time: formatRelativeTime(reply.createdAt), bodyText: reply.body,
            markId: linkedMark?.id ?? null,
            reactions: reply.reactions ?? [], isChild: true,
            onReact: reaction => onReactComment?.(entry.id, reply.id, reaction),
            onDelete: () => onDeleteComment?.(entry.id, reply.id),
          }))
        }
        thread.append(rootNode, replyList)
        group.append(thread)
      } else {
        group.append(rootNode)
      }
    }

    if (!roots.length && entry.question) {
      count++
      group.append(buildMessageRow({
        key: `q:${entry.id}`, variantId: entry.id,
        author: { name: 'Agent', role: 'agent', initials: 'AI' }, time: '', bodyText: entry.question,
      }))
    }

    for (const mark of marks) {
      // A comment mark's own reaction still shows beside its linked comment.
      if (linkedMarkIds.has(mark.id) && !(mark.reaction && REACTION_GLYPHS[mark.reaction])) continue
      count++
      const isAgent = mark.source === 'agent' || mark.kind === 'changed'
      group.append(buildMessageRow({
        key: `m:${mark.id}`, variantId: entry.id,
        author: isAgent ? { name: 'Agent', role: 'agent', initials: 'AI' } : { name: 'Reviewer', role: 'human', initials: 'RV' },
        time: formatRelativeTime(mark.createdAt), bodyText: mark.note || mark.label || '',
        callsign: mark.rect ? mark.callsign : null, markId: mark.id,
        reactions: mark.reaction && REACTION_GLYPHS[mark.reaction] ? [mark.reaction] : [],
        isActive: activeMarkId === mark.id,
        onReact: reaction => onUpdateMark?.(entry.id, mark.id, { reaction: mark.reaction === reaction ? null : reaction }),
        onDelete: () => onDeleteMark?.(entry.id, mark.id),
      }))
    }

    const activeMark = editable && activeMarkId ? marksById.get(activeMarkId) : null
    if (activeMark) group.append(replyField(entry.id, activeMark, roots.find(c => c.markId === activeMark.id)?.id))
    return count ? group : null
  }

  function renderCanvasSketches() {
    if (!canvasSketches.length) return null
    const group = ui.element('section', 'vr-fb-group vr-fb-canvas-group')
    group.append(ui.element('div', 'vr-fb-group-title', 'On the canvas'))
    for (const sketch of canvasSketches) {
      const row = buildMessageRow({
        key: `s:${sketch.id}`, variantId: '__canvas__',
        author: { name: 'Reviewer', role: 'human', initials: 'RV' }, time: 'Canvas',
        bodyText: sketch.text || sketch.label || sketch.kind, callsign: sketch.callsign,
        onSelectCallsign: sketch.callsign ? () => onSelectSketch?.(sketch.id) : null,
      })
      row.addEventListener('pointerenter', () => onHoverSketch?.(sketch.id))
      row.addEventListener('pointerleave', () => onHoverSketch?.(null))
      row.addEventListener('click', event => { event.stopPropagation(); onSelectSketch?.(sketch.id) })
      group.append(row)
    }
    return group
  }

  function render() {
    if (!isVisible()) { feed.replaceChildren(); return }
    const nodes = []
    if (errorText) nodes.push(ui.element('p', 'vr-fb-error', errorText))
    for (const entry of entries) {
      const node = renderVariantGroup(entry)
      if (node) nodes.push(node)
    }
    const sketchGroup = renderCanvasSketches()
    if (sketchGroup) nodes.push(sketchGroup)
    if (!nodes.length) nodes.push(ui.element('p', 'vr-fb-empty', 'No feedback yet. Press C to comment, or R, ⇧L, L, or T to annotate.'))
    const replyFocused = reply?.form.contains(document.activeElement)
    feed.replaceChildren(...nodes)
    if (reply && !reply.form.isConnected) reply = null
    else if (replyFocused) reply.input.focus({ preventScroll: true })
  }

  function scrollToVariant(variantId) {
    if (!isVisible() || !variantId) return
    feed.querySelector(`.vr-fb-group[data-variant-id="${CSS.escape(variantId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  return {
    get open() { return isVisible() },
    get floating() { return isFloating() && isFeedbackTab() },
    openFloating() {
      wantTab = true
      attachToHost()
      const host = dock.firstElementChild
      if (!host || isVisible()) return
      if (isUiVisible()) { selectFeedbackTab(); syncVisibility(); return }
      host.dispatchEvent(new CustomEvent('open-workspace-inspector', { detail: { feedback: true, floating: true } }))
      syncVisibility()
    },
    dismissFloating() {
      if (!isFloating()) return
      openPickerKey = null
      dock.firstElementChild?.dispatchEvent(new Event('hide-workspace-inspector'))
      dock.removeAttribute('data-inspector-floating')
      syncVisibility()
    },
    showTab() {
      wantTab = true
      attachToHost()
      selectFeedbackTab()
      syncVisibility()
    },
    leaveTab() {
      wantTab = false
    },
    show(active) {
      wantTab = Boolean(active)
      if (active) { attachToHost(); selectFeedbackTab(); syncVisibility() }
      else { openPickerKey = null }
    },
    setEntries(nextEntries, nextFocusedId = focusedVariantId, nextActiveMarkId = activeMarkId, nextSketches = canvasSketches) {
      entries = nextEntries ?? []; focusedVariantId = nextFocusedId; activeMarkId = nextActiveMarkId
      canvasSketches = nextSketches ?? []; errorText = null; render()
    },
    focusVariant(variantId, { scroll = true } = {}) {
      focusedVariantId = variantId
      for (const group of feed.querySelectorAll('.vr-fb-group')) group.toggleAttribute('data-focused', group.dataset.variantId === variantId)
      if (scroll) scrollToVariant(variantId)
    },
    setActiveMark(markId, { scroll = false } = {}) {
      const changed = activeMarkId !== markId
      activeMarkId = markId
      if (changed && editable) render()
      let target = null
      for (const msg of feed.querySelectorAll('.vr-fb-msg[data-mark-id]')) {
        if (msg.dataset.markId === activeMarkId) { msg.dataset.active = 'true'; target = msg }
        else delete msg.dataset.active
      }
      if (scroll && target && isVisible()) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    },
    setHoverMark(markId) {
      for (const msg of feed.querySelectorAll('.vr-fb-msg[data-mark-id]')) {
        if (msg.dataset.markId === markId) msg.dataset.hover = 'true'
        else delete msg.dataset.hover
      }
    },
    setError(message) { errorText = message; render() },
  }
}

(() => {
  const ui = window.LocalhostInspector
  const pixels = /^-?(?:\d+\.?\d*|\.\d+)(?:e-\d+)?px$/i
  ui.scrubPixels = value => pixels.test(value) ? parseFloat(value) : NaN
  ui.scrubAverage = values => values.reduce((sum, value) => sum + value, 0) / values.length

  ui.bindNumericScrub = (handle, plan, begin, label) => {
    handle.dataset.scrubHandle = ''
    ui.setTooltip(handle, 'Drag to adjust ' + label.toLowerCase())
    handle.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0) return
      const handle = event.currentTarget
      const field = handle.parentElement
      const input = field.querySelector('input')
      const available = () => input?.isConnected && field.contains(input) && handle.parentElement === field &&
        !field.closest('[hidden]') && !field.closest('[aria-busy="true"]') &&
        !input.disabled && (!input.readOnly || field.hasAttribute('data-scrub-auto'))
      if (!available()) return
      const pointer = event.pointerId
      const draft = input.value
      const valueText = input.getAttribute('aria-valuetext')
      const owner = handle.ownerDocument.defaultView
      const listeners = new AbortController()
      const options = { capture: true, signal: listeners.signal }
      const views = new Set([owner, window])
      const { seed, min = 0, max = 2000, format = String, showPreview } = plan
      let lastX = event.clientX
      let position = seed
      let value = seed
      let active = false
      let previewing = false
      const visibility = new MutationObserver(() => {
        if (!available()) session.cancel()
      })
      const session = begin(plan, available, cleanup)
      if (!session) return
      event.preventDefault()
      ui.dismissTooltip()
      try { handle.setPointerCapture(pointer) }
      catch { session.cancel(); return }

      // Releasing capture on Escape can send the resulting click to the app.
      // Consume this press's click without swallowing a later ordinary press.
      const clickEvents = new AbortController()
      const clickOptions = { capture: true, signal: clickEvents.signal }
      for (const view of views) {
        view.addEventListener('click', event => {
          if (event.pointerId !== pointer || event.detail === 0) return
          clickEvents.abort()
          event.preventDefault()
          event.stopImmediatePropagation()
        }, clickOptions)
        view.addEventListener('pointerdown', event => {
          if (event.isPrimary) clickEvents.abort()
        }, clickOptions)
      }
      visibility.observe(handle.getRootNode(), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] })
      // A dock may belong to a different document from the inspected app.
      visibility.observe(handle.getRootNode().host.parentNode, { childList: true })

      function cleanup() {
        listeners.abort()
        visibility?.disconnect()
        if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer)
        field.removeAttribute('data-scrubbing')
        restoreInput()
        if (previewing) showPreview?.(field)
      }
      function restoreInput() {
        input.value = draft
        if (valueText !== null) input.setAttribute('aria-valuetext', valueText)
      }
      function move(event) {
        if (event.pointerId !== pointer || !available()) return
        const delta = event.clientX - lastX
        if (!delta || (!active && Math.abs(delta) < 3)) return
        event.preventDefault()
        event.stopPropagation()
        if (!active) {
          active = true
          field.setAttribute('data-scrubbing', '')
          if (!plan.keepPopup) ui.closeMenu()
        }
        lastX = event.clientX
        let rate = 0.5
        if (event.shiftKey) rate *= 10
        if (event.altKey) rate *= 0.1
        position = Math.min(max, Math.max(min, position + delta * rate))
        const next = Math.abs(position - seed) < 1e-8 ? seed : Number(position.toFixed(plan.integer ? 0 : 2))
        if (next === value) return
        if (!session.preview(next)) return
        value = next
        if (value === seed) restoreInput()
        else {
          input.value = format(value)
          input.removeAttribute('aria-valuetext')
        }
        if (previewing !== (value !== seed)) {
          previewing = value !== seed
          showPreview?.(field)
        }
      }
      function end(event) {
        if (event.pointerId !== pointer) return
        event.preventDefault()
        event.stopPropagation()
        const focus = !active && session.valid()
        session.finish(value)
        if (focus && available()) {
          input.focus({ preventScroll: true })
          input.select()
        }
      }
      function cancelPointer(event) {
        if (event.pointerId === pointer) session.cancel()
      }
      handle.addEventListener('pointermove', move, options)
      handle.addEventListener('pointerup', end, options)
      handle.addEventListener('pointercancel', cancelPointer, options)
      handle.addEventListener('lostpointercapture', cancelPointer, options)
      for (const view of views) {
        view.addEventListener('keydown', event => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopImmediatePropagation()
          session.cancel()
        }, options)
        view.addEventListener('blur', event => { if (event.target === view) session.cancel() }, options)
        view.addEventListener('pagehide', session.cancel, options)
      }
    }
  }
  // ArrowUp/ArrowDown step by 1 and Shift by 10. With a scrub plan, a burst previews live
  // like a drag and saves one edit once it settles, on Enter, on Tab, or on blur.
  // Escape cancels the burst back to its starting value; typing a replacement drops the
  // preview without saving an intermediate step. Without a plan, the burst updates the
  // draft and submits once through change while the field is still active.
  const stepSettle = 400
  const stepBursts = new WeakMap()
  ui.bindNumericStep = (input, plan, begin, blocked) => {
    const keydown = input.onkeydown
    const blur = input.onblur
    function start(target) {
      const field = target.parentElement
      const suffix = /%\s*$/.test(target.value) ? '%' : ''
      const typed = ui.evaluateNumber(target.value, suffix || 'px')
      const from = Number.isFinite(typed) ? typed : parseFloat(target.value)
      if (!Number.isFinite(from) || !field) return null
      const available = () => target.isConnected && field.contains(target) && !field.closest('[hidden]') &&
        !field.closest('[aria-busy="true"]') && !target.disabled && !target.readOnly
      const state = {
        input: target, from, value: from, draft: target.value, timer: 0, session: null, finishing: false, available,
        valueText: target.getAttribute('aria-valuetext'), suffix,
      }
      if (plan) state.session = begin(plan, available, () => {
        clearTimeout(state.timer)
        if (stepBursts.get(target) === state) stepBursts.delete(target)
        if (!state.finishing) restore(state)
      })
      stepBursts.set(target, state)
      return state
    }
    function restore(state) {
      state.input.value = state.draft
      if (state.valueText !== null) state.input.setAttribute('aria-valuetext', state.valueText)
    }
    function flush(target) {
      const state = stepBursts.get(target)
      if (!state) return
      stepBursts.delete(target)
      clearTimeout(state.timer)
      const { session } = state
      if (session) {
        state.finishing = session.valid()
        session.finish(state.value)
        if (state.finishing) target.defaultValue = target.value
      } else if (state.available() && state.value !== state.from) {
        target.dispatchEvent(new Event('change'))
        if (!target.hasAttribute('aria-invalid')) target.defaultValue = target.value
      }
    }
    function cancel(target) {
      const state = stepBursts.get(target)
      if (!state) return
      stepBursts.delete(target)
      clearTimeout(state.timer)
      if (state.session) state.session.cancel()
      else restore(state)
    }
    function abortPreview(target) {
      const state = stepBursts.get(target)
      if (!state) return
      stepBursts.delete(target)
      clearTimeout(state.timer)
      if (state.session) {
        state.finishing = true
        state.session.cancel()
      }
    }
    function step(event) {
      const target = event.currentTarget
      const burst = stepBursts.get(target)
      if (burst && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancel(target)
        return true
      }
      const arrow = (event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.isComposing
      if (!arrow) {
        if (burst && (event.key === 'Enter' || event.key === 'Tab')) flush(target)
        else if (burst && !['Shift', 'Alt', 'Control', 'Meta'].includes(event.key)) abortPreview(target)
        return false
      }
      // Native number stepping would save every press, so the arrows never reach it.
      event.preventDefault()
      if (event.altKey || event.ctrlKey || event.metaKey || blocked || target.readOnly || target.disabled || target.getAttribute('aria-valuetext') === 'Mixed') return true
      const active = burst ?? start(target)
      if (!active) return true
      const { min = Number(target.min || 0), max = Number(target.max || 2000), integer = false, format } = plan ?? {}
      const delta = (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? 10 : 1)
      const next = Math.min(max, Math.max(min, Number((active.value + delta).toFixed(integer ? 0 : 2))))
      if (next !== active.value) {
        if (active.session && !active.session.preview(next)) return true
        active.value = next
        target.value = format ? format(next) : next + active.suffix
        target.removeAttribute('aria-valuetext')
        target.select()
      }
      clearTimeout(active.timer)
      active.timer = setTimeout(() => flush(target), stepSettle)
      return true
    }
    input.onkeydown = event => { if (!step(event)) return keydown?.(event) }
    input.onblur = event => {
      flush(event.currentTarget)
      return blur?.(event)
    }
  }
})()

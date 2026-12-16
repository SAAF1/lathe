(() => {
  const ui = window.LocalhostInspector
  const pixel = document.createElement('canvas')
  pixel.width = pixel.height = 1
  const context = pixel.getContext('2d', { willReadFrequently: true })

  function rgba(value) {
    if (!context || !CSS.supports('color', value)) return [0, 0, 0, 255]
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const alpha = context.getImageData(0, 0, 1, 1).data[3]
    // Read RGB at full opacity so low-alpha colors retain usable slider coordinates.
    context.fillStyle = 'color(from ' + value + ' srgb r g b / 1)'
    context.fillRect(0, 0, 1, 1)
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
    return [red, green, blue, alpha]
  }

  ui.colorChannels = rgba

  // Hex is a display approximation for colors outside 8-bit sRGB.
  ui.colorFieldText = value => {
    const color = ui.normalizeSolidColor(value)
    if (!color || !context) return ui.colorText(value)
    const channels = rgba(color)
    if (channels[3] === 255) channels.pop()
    return channels.map(channel => channel.toString(16).padStart(2, '0')).join('').toUpperCase()
  }

  function hsv(red, green, blue) {
    const [r, g, b] = [red / 255, green / 255, blue / 255]
    const max = Math.max(r, g, b)
    const delta = max - Math.min(r, g, b)
    let hue = 0
    if (delta && max === r) hue = (g - b) / delta
    else if (delta && max === g) hue = 2 + (b - r) / delta
    else if (delta) hue = 4 + (r - g) / delta
    return { hue: (hue * 60 + 360) % 360, saturation: max ? delta / max : 0, brightness: max }
  }

  function rgb(hue, saturation, brightness) {
    return [5, 3, 1].map(offset => {
      const step = (offset + hue / 60) % 6
      return Math.round(255 * (brightness - brightness * saturation * Math.max(0, Math.min(step, 4 - step, 1))))
    })
  }

  const clamp = value => Math.min(1, Math.max(0, value))
  let pickerCount = 0

  ui.solidColorPicker = (initialValue, onChange, onPreview, { validate, invalidMessage = 'Enter a solid color.' } = {}) => {
    const panel = ui.element('div', 'li-solid-color')
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-label', 'Custom')
    const plane = ui.element('button', 'li-color-plane')
    plane.type = 'button'
    plane.setAttribute('aria-label', 'Saturation and brightness. Use arrow keys to adjust.')
    const handle = ui.element('span', 'li-color-reticle')
    plane.append(handle)
    const tracks = ui.element('div', 'li-color-tracks')
    const sliders = ui.element('div', 'li-color-sliders')
    const makeSlider = (label, max) => {
      const slider = ui.element('input', 'li-color-slider')
      slider.type = 'range'
      slider.min = '0'
      slider.max = String(max)
      slider.setAttribute('aria-label', label)
      sliders.append(slider)
      return slider
    }
    const hue = makeSlider('Hue', 360)
    hue.classList.add('li-color-hue')
    const opacity = makeSlider('Opacity', 100)
    opacity.classList.add('li-color-opacity')
    const browser = typeof window.EyeDropper === 'function' ? window : null
    const sample = ui.action('Sample color', 'sampleColor', () => { void sampleColor() }, !browser)
    if (!browser) ui.setTooltip(sample, 'Screen sampling is unavailable in this browser')
    tracks.append(sample, sliders)

    const field = ui.element('label', 'li-field li-solid-color-value')
    field.append(ui.element('span', 'li-prefix', 'Color'))
    const input = ui.element('input')
    input.setAttribute('aria-label', 'Custom color value')
    input.spellcheck = false
    field.append(input)
    const error = ui.element('p', 'li-color-picker-message')
    error.id = 'li-solid-color-error-' + ++pickerCount
    error.setAttribute('role', 'alert')
    error.hidden = true
    panel.append(plane, tracks, field, error)

    let state
    let currentValue
    let acceptedValue
    let pointer
    let sampler
    let pending = false
    function showError(message) {
      error.textContent = message
      error.hidden = !message
      if (message) {
        input.setAttribute('aria-invalid', 'true')
        input.setAttribute('aria-describedby', error.id)
      } else {
        input.removeAttribute('aria-invalid')
        input.removeAttribute('aria-describedby')
      }
    }
    function display() {
      const { hue: angle, saturation, brightness, alpha } = state
      plane.style.backgroundColor = 'hsl(' + angle + ' 100% 50%)'
      handle.style.left = saturation * 100 + '%'
      handle.style.top = (1 - brightness) * 100 + '%'
      hue.value = String(Math.round(angle))
      opacity.value = String(Math.round(alpha * 100))
      opacity.style.setProperty('--li-picked-rgb', rgb(angle, saturation, brightness).join(' '))
      input.value = ui.colorText(currentValue)
    }
    function showValue(value) {
      currentValue = value
      const [red, green, blue, alpha] = rgba(value)
      const next = hsv(red, green, blue)
      const previous = state && rgb(state.hue, state.saturation, state.brightness)
      if (state && (!next.saturation || [red, green, blue].every((channel, index) => channel === previous[index]))) {
        next.hue = state.hue
      }
      state = { ...next, alpha: alpha / 255 }
      display()
    }
    let previewing = false
    function clearPreview() {
      if (previewing) onPreview?.(null)
      previewing = false
    }
    function reset(value) {
      clearPreview()
      acceptedValue = value ?? null
      // Mixed paint has no accepted value. Start its controls at black.
      showValue(acceptedValue ?? 'rgb(0, 0, 0)')
    }
    function updateValue() {
      const { hue: angle, saturation, brightness, alpha } = state
      currentValue = 'rgb(' + rgb(angle, saturation, brightness).join(' ') + ' / ' + alpha + ')'
      if (onPreview) { previewing = true; onPreview(currentValue) }
      display()
    }
    async function commit(value = currentValue) {
      if (pending) return
      const draft = ui.colorValue(value.trim())
      const next = ui.normalizeSolidColor(draft)
      if (!next || (validate && !validate(draft, next))) { showError(invalidMessage); return }
      showError('')
      if (acceptedValue !== null && next === ui.normalizeSolidColor(acceptedValue)) {
        reset(acceptedValue)
        return
      }
      pending = true
      panel.setAttribute('aria-busy', 'true')
      try {
        await onChange(next)
        if (panel.isConnected) reset(next)
      } catch (cause) {
        if (panel.isConnected) {
          reset(acceptedValue)
          showError(cause.message || 'Could not apply color.')
        }
      } finally {
        pending = false
        panel.removeAttribute('aria-busy')
      }
    }
    function move(event) {
      const bounds = plane.getBoundingClientRect()
      state.saturation = clamp((event.clientX - bounds.left) / bounds.width)
      state.brightness = 1 - clamp((event.clientY - bounds.top) / bounds.height)
      updateValue()
    }
    plane.onpointerdown = event => {
      if (event.button !== 0 || pending || pointer) return
      // Text and plane edit the same draft. Transfer focus before drawing the
      // first point so blur cannot save an intermediate plane coordinate.
      const draft = input.matches(':focus') && input.value !== ui.colorText(currentValue) ? input.value : null
      pointer = { id: event.pointerId, draft }
      plane.focus({ preventScroll: true })
      const color = draft && ui.normalizeSolidColor(ui.colorValue(draft.trim()))
      if (color) showValue(color)
      plane.setPointerCapture(event.pointerId)
      move(event)
    }
    plane.onpointermove = event => { if (pointer?.id === event.pointerId) move(event) }
    plane.onpointerup = event => {
      if (pointer?.id !== event.pointerId) return
      pointer = null
      void commit()
    }
    plane.onpointercancel = plane.onlostpointercapture = event => {
      if (pointer?.id !== event.pointerId) return
      const { draft } = pointer
      pointer = null
      reset(acceptedValue)
      if (draft !== null) {
        input.value = draft
        void commit(draft)
      }
    }
    plane.onkeydown = event => {
      const axes = { ArrowLeft: ['saturation', -1], ArrowRight: ['saturation', 1], ArrowUp: ['brightness', 1], ArrowDown: ['brightness', -1] }
      const axis = axes[event.key]
      if (!axis || pending) return
      event.preventDefault()
      const [key, step] = axis
      state[key] = clamp(state[key] + step * (event.shiftKey ? 0.1 : 0.01))
      updateValue()
      void commit()
    }
    hue.oninput = () => { if (pending) { display(); return } state.hue = Number(hue.value); updateValue() }
    opacity.oninput = () => { if (pending) { display(); return } state.alpha = Number(opacity.value) / 100; updateValue() }
    hue.onchange = opacity.onchange = () => { void commit() }
    input.onchange = () => { if (!pointer) void commit(input.value) }
    input.onkeydown = event => {
      if (event.isComposing) return
      // Escape on a typed or rejected draft restores the last accepted color and keeps this
      // picker (and any parent popup) open. A clean Escape reaches the popup, which closes one layer.
      if (event.key === 'Escape' && !pending && (input.value !== ui.colorText(currentValue) || !error.hidden)) {
        event.preventDefault()
        event.stopPropagation()
        reset(acceptedValue)
        showError('')
        return
      }
      if (event.key !== 'Enter') return
      event.preventDefault()
      void commit(input.value)
    }
    input.oninput = () => { if (!error.hidden) showError('') }

    function stopSampling() {
      sampler?.abort()
      if (previewing) {
        pointer = null
        reset(acceptedValue)
      }
    }
    hue.onpointercancel = opacity.onpointercancel = () => reset(acceptedValue)
    async function sampleColor() {
      if (!browser || sampler || pending) return
      const controller = new AbortController()
      sampler = controller
      showError('')
      try {
        const { sRGBHex } = await new browser.EyeDropper().open({ signal: controller.signal })
        if (panel.isConnected && !controller.signal.aborted) await commit(sRGBHex)
      } catch (cause) {
        if (panel.isConnected && cause.name !== 'AbortError') showError('Could not sample color. Try the color controls.')
      } finally {
        sampler = null
      }
    }
    reset(initialValue)
    return { panel, reset, stopSampling }
  }
})()

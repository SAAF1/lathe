// Replay's action primitives. Legacy { role, label } clicks keep findControl and openControl.
// Recipe steps (click, fill, select, check, expectText) run through runRecipeStep, shared by the
// Canvas and Lathe's guarded capture browser: runRecipeStep and hasVisibleText are self-contained,
// so Playwright serializes them into the app page while the Canvas calls them on an iframe document.

import { observePage } from './page-state.mjs'

export const recipeOps = ['click', 'fill', 'select', 'check', 'expectText']
export const isRecipeStep = step => typeof step?.op === 'string'
// Recipes come from the gap compiler. A frame that starts on another route, or that fills,
// selects or checks, is one too, whatever produced it.
export const isRecipeFrame = frame => Boolean(frame && (frame.recipe || frame.startRoute || frame.steps?.some(isRecipeStep)))

// Legacy { role, label } clicks: the mapper's own control search and press.
export function findControl(doc, step) {
  return observePage(doc, 'control', step)
}

function scrollControlIntoView(control) {
  if (typeof control.scrollIntoViewIfNeeded === 'function') {
    control.scrollIntoViewIfNeeded(true)
    return
  }
  const view = control.ownerDocument?.defaultView
  const rect = control.getBoundingClientRect?.()
  if (!view || !rect) return
  if (rect.top < 0 || rect.bottom > view.innerHeight || rect.left < 0 || rect.right > view.innerWidth) {
    control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
  }
}

// A tree row (WAI-ARIA, MUI, VS Code, Lathe's Layers) often listens on its visible line, not on the
// treeitem wrapper, so nested rows do not select their parent. Pressing the line bubbles to both.
// runRecipeStep keeps its own copy because it must stay self-contained.
export function pressTarget(control) {
  if (control.getAttribute('role') !== 'treeitem') return control
  return [...control.children].find(child => child.innerText?.trim() && child.getClientRects().length && !child.matches('[role="group"], button')) ?? control
}

export function openControl(control) {
  scrollControlIntoView(control)
  control = pressTarget(control)
  const view = control.ownerDocument.defaultView
  const events = { bubbles: true, cancelable: true, composed: true, button: 0, view }
  // Some tabs and popovers open on press rather than click.
  control.dispatchEvent(new view.PointerEvent('pointerdown', { ...events, pointerType: 'mouse', isPrimary: true, buttons: 1 }))
  control.dispatchEvent(new view.MouseEvent('mousedown', { ...events, buttons: 1 }))
  control.click()
}

// Visible text anywhere on the page, open shadow roots included and Lathe's own UI excluded
// (except Real Inner Lathe's panel, which the workbench marks data-lathe-inner).
export function hasVisibleText(doc, text) {
  const norm = value => String(value ?? '').replace(/\s+/g, ' ')
  const wanted = norm(text).trim()
  const body = doc?.body
  if (!wanted || !body) return false
  if (norm(body.innerText).includes(wanted)) return true
  const roots = []
  const collect = scope => {
    for (const node of scope.querySelectorAll('*')) {
      if (node.shadowRoot && (!String(node.id).startsWith('localhost-inspector') ||
          (node.id === 'localhost-inspector' && node.hasAttribute('data-lathe-inner')))) roots.push(node.shadowRoot)
    }
  }
  collect(body)
  for (let index = 0; index < roots.length && index < 200; index++) {
    for (const child of roots[index].children) {
      if (!['STYLE', 'SCRIPT', 'TEMPLATE'].includes(child.tagName) && child.getClientRects().length &&
          norm(child.innerText).includes(wanted)) return true
    }
    collect(roots[index])
  }
  return false
}

// A visible tree row, option or chip marked selected (aria-selected) or current (aria-current), by name:
// a recipe checkpoint for a state that shows no new text. `observe` is page-state's observePage.
export function isSelectedItem(doc, label, observe) {
  return observe(doc, 'deep', '[aria-selected="true"], [aria-current]:not([aria-current="false"])')
    .some(node => (node.getAttribute('aria-label') || node.innerText || '').replace(/\s+/g, ' ').trim() === label)
}

// One recipe step. `observe` is page-state's observePage (its open-shadow search), `hasText` is
// hasVisibleText, `alive` may throw to stop the step, and `absentText` must not be visible yet:
// it is the recipe's expected result, checked just before the last action.
export async function runRecipeStep(doc, step, { observe, hasText, alive = () => true, timeoutMs = 4500, absentText = null }) {
  const view = doc.defaultView
  const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const failure = (stage, message) => Object.assign(Error(message), { stage, controlLabel: step.label })
  const until = (read, stage, message) => new Promise((resolve, reject) => {
    const end = Date.now() + timeoutMs
    const tick = () => {
      try {
        if (!alive()) throw failure('cancelled', 'State unavailable')
        const found = read()
        if (found) return resolve(found)
        if (Date.now() >= end) throw failure(stage, message)
        setTimeout(tick, 25)
      } catch (error) { reject(error) }
    }
    tick()
  })
  // A controlled framework re-renders after the input event; read the value after that.
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))
  const byId = (node, id) => node.getRootNode().getElementById?.(id) ?? doc.getElementById(id)
  const labelText = label => {
    const copy = label.cloneNode(true)
    for (const nested of copy.querySelectorAll('input, select, textarea, [role="listbox"]')) nested.remove()
    return norm(copy.textContent)
  }
  const referenced = node => (node.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/).filter(Boolean)
    .map(id => byId(node, id)?.textContent).filter(Boolean)
  // Accessible-name style: a password field or an input without a role is still found by its label.
  const labelOf = node => {
    const named = referenced(node).join(' ')
    if (named) return norm(named)
    if (node.getAttribute('aria-label')) return norm(node.getAttribute('aria-label'))
    const forLabel = node.id && node.getRootNode().querySelector?.('label[for="' + CSS.escape(node.id) + '"]')
    if (forLabel) return labelText(forLabel)
    const wrapping = node.closest('label')
    if (wrapping) return labelText(wrapping)
    if (node.matches('input[type="button"], input[type="submit"], input[type="reset"]')) return norm(node.value)
    if (node.matches('input, textarea, select')) return norm(node.getAttribute('placeholder') || node.title)
    return norm(node.innerText || node.querySelector('img[alt]')?.getAttribute('alt') || node.title)
  }
  const roleOf = node => {
    const explicit = node.getAttribute('role')
    if (explicit) return explicit.split(/\s+/)[0]
    if (node.tagName === 'A') return 'link'
    if (node.tagName === 'SELECT') return 'combobox'
    if (node.tagName === 'TEXTAREA') return 'textbox'
    if (node.tagName !== 'INPUT') return 'button'
    const type = (node.getAttribute('type') || 'text').toLowerCase()
    return ['checkbox', 'radio'].includes(type) ? type : ['button', 'submit', 'reset', 'image'].includes(type) ? 'button' : 'textbox'
  }
  const textTypes = ['text', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week']
  const kinds = {
    click: 'button, a[href], summary, input[type="button"], input[type="submit"], input[type="reset"], [role="button"], [role="link"], ' +
      '[role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], ' +
      '[role="checkbox"], [role="switch"], [role="treeitem"]',
    fill: 'input:not([type]), ' + textTypes.map(type => 'input[type="' + type + '"]').join(', ') +
      ', textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
    select: 'select, [role="combobox"], [aria-haspopup="listbox"]',
    check: 'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"], ' +
      '[role="menuitemcheckbox"], [role="menuitemradio"]',
    option: '[role="option"], [role="menuitem"], [role="menuitemradio"], [cmdk-item]',
  }
  const usable = node => !node.disabled && node.getAttribute('aria-disabled') !== 'true' && !(step.op === 'fill' && node.readOnly)
  const sameLabel = (actual, wanted) => actual === wanted || actual.replace(/\s*\*$/, '') === wanted
  // MUI names a select trigger by its label plus its current value; the label alone also counts.
  const names = node => step.op === 'select' ? [labelOf(node), norm(referenced(node)[0])] : [labelOf(node)]
  const find = (selector, wanted, role) => {
    const matches = observe(doc, 'deep', selector).filter(node =>
      usable(node) && (!role || roleOf(node) === role) && names(node).some(name => sameLabel(name, wanted)))
    return Number.isInteger(step.nth) ? matches[step.nth] ?? null : matches.length === 1 ? matches[0] : null
  }
  const control = (selector, role) => until(() => find(selector, step.label, role), 'control', 'Control "' + step.label + '" not found')
  const beforeLast = () => {
    if (absentText && hasText(doc, absentText)) throw failure('checkpoint', 'Expected text "' + absentText + '" was visible before the last step')
  }
  // Same as pressTarget above: a tree row is pressed on its visible line.
  const press = (control, down = true) => {
    const node = control.getAttribute('role') !== 'treeitem' ? control
      : [...control.children].find(child => child.innerText?.trim() && child.getClientRects().length && !child.matches('[role="group"], button')) ?? control
    const box = node.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, composed: true, button: 0, view,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }
    const pointer = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true }
    if (down) {
      node.dispatchEvent(new view.PointerEvent('pointerdown', { ...pointer, buttons: 1 }))
      node.dispatchEvent(new view.MouseEvent('mousedown', { ...at, buttons: 1 }))
    }
    // Radix Select swallows the first pointerup after it opens. Releasing before the click lets an
    // option select on the click itself, so no press delay is needed.
    node.dispatchEvent(new view.PointerEvent('pointerup', pointer))
    node.dispatchEvent(new view.MouseEvent('mouseup', at))
    node.click()
  }
  // React, Vue and Svelte track the last value they rendered. The prototype setter skips React's
  // instance setter, and the reset tracker makes the input event read as a real change.
  const setNative = (node, key, value) => {
    const type = [view.HTMLTextAreaElement, view.HTMLSelectElement, view.HTMLInputElement].find(kind => node instanceof kind)
    const previous = node[key]
    Object.getOwnPropertyDescriptor(type.prototype, key).set.call(node, value)
    node._valueTracker?.setValue(String(previous))
    node.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new view.Event('change', { bubbles: true, composed: true }))
  }

  if (step.op === 'expectText') {
    await until(() => hasText(doc, step.label), 'checkpoint', 'Text "' + step.label + '" did not appear')
    return
  }
  if (step.op === 'click') {
    const node = await control(kinds.click, step.role)
    beforeLast()
    press(node)
    return
  }
  if (step.op === 'fill') {
    const node = await control(kinds.fill)
    beforeLast()
    const value = String(step.value ?? '')
    // Focus events without moving focus, so typing can never land in a hidden app.
    const focusEvents = types => { for (const type of types) node.dispatchEvent(new view.FocusEvent(type, { bubbles: type.endsWith('in') || type.endsWith('out'), composed: true })) }
    focusEvents(['focus', 'focusin'])
    if (node.isContentEditable) {
      node.textContent = value
      node.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, data: value }))
    } else setNative(node, 'value', value)
    focusEvents(['blur', 'focusout'])
    await settle()
    const shown = node.isContentEditable ? norm(node.textContent) : node.value
    if (shown !== (node.isContentEditable ? norm(value) : value)) throw failure('control', 'Field "' + step.label + '" did not keep its value')
    return
  }
  if (step.op === 'check') {
    const node = await control(kinds.check)
    beforeLast()
    const wanted = step.value !== false
    const native = node.matches('input')
    const isOn = () => native ? node.checked : node.getAttribute('aria-checked') === 'true'
    if (isOn() !== wanted) {
      if (native) node.click()
      else press(node)
    }
    await until(() => isOn() === wanted, 'control', 'Control "' + step.label + '" did not change')
    return
  }
  if (step.op === 'select') {
    const trigger = await control(kinds.select)
    beforeLast()
    if (trigger.tagName === 'SELECT') {
      const option = [...trigger.options].find(item => norm(item.text) === step.option || item.value === step.option)
      if (!option) throw failure('control', 'Option "' + step.option + '" not found')
      setNative(trigger, 'value', option.value)
      await settle()
      if (trigger.value !== option.value) throw failure('control', 'Select "' + step.label + '" did not keep its value')
      return
    }
    press(trigger)
    const option = await until(() => observe(doc, 'deep', kinds.option).find(node => usable(node) && sameLabel(labelOf(node), step.option)),
      'control', 'Option "' + step.option + '" not found')
    press(option, false)
    // Done when the trigger shows the choice, even if the picker (a command list) stays open.
    await until(() => {
      const shown = trigger.isConnected ? trigger : find(kinds.select, step.label)
      return shown && norm(shown.innerText || shown.value).includes(step.option)
    }, 'control', 'Picker "' + step.label + '" did not show "' + step.option + '"')
    return
  }
  throw failure('control', 'Unknown recipe step ' + step.op)
}

// Canvas only, while a recipe replays in a hidden candidate iframe: after every step, keyboard
// focus goes back to the Canvas element that had it, so typing cannot land in the hidden app, and
// a real key press or pointer press stops the replay.
export function recipeInputGuard(app) {
  const host = app.ownerDocument
  const prior = host.activeElement
  let interrupted = false
  const onInput = event => {
    if (event.isTrusted && !['Meta', 'Shift', 'Control', 'Alt'].includes(event.key)) interrupted = true
  }
  for (const type of ['keydown', 'pointerdown']) host.addEventListener(type, onInput, true)
  const check = () => {
    if (interrupted) throw Object.assign(Error('Replay stopped by input'), { stage: 'cancelled' })
  }
  return {
    check,
    afterStep() {
      if (host.activeElement !== prior) {
        if (prior && prior !== host.body && prior.isConnected) prior.focus({ preventScroll: true })
        else host.activeElement?.blur?.()
      }
      check()
    },
    release() { for (const type of ['keydown', 'pointerdown']) host.removeEventListener(type, onInput, true) },
  }
}

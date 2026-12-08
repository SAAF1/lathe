// Reversible per-frame Light/Dark theme emulation inside a same-origin app iframe.
// Supports apps driven by prefers-color-scheme media queries, window.matchMedia,
// root .dark/.light classes (Tailwind/shadcn/Base UI), and [data-theme] attributes.

const darkQuery = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi
const lightQuery = /\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi
const hasColorSchemeQuery = q => /\(\s*prefers-color-scheme\s*:\s*(?:dark|light)\s*\)/i.test(q)

function rewriteMediaText(orig, mode) {
  if (!mode) return orig
  const isDark = mode === 'dark'
  // Use valid media-feature expressions so compound queries like
  // "(min-width: 800px) and (prefers-color-scheme: dark)" stay syntactically valid.
  return orig
    .replace(darkQuery, isDark ? '(min-width: 0px)' : '(max-width: -1px)')
    .replace(lightQuery, isDark ? '(max-width: -1px)' : '(min-width: 0px)')
}

function syncMediaRules(doc, mode, originalMedia) {
  for (const sheet of doc.styleSheets) {
    let rules
    try { rules = sheet.cssRules } catch { continue }
    const walk = list => {
      for (const rule of list) {
        if (rule.type === 4 && rule.media) {
          const orig = originalMedia.get(rule) ?? rule.media.mediaText
          if (hasColorSchemeQuery(orig)) {
            if (!originalMedia.has(rule)) originalMedia.set(rule, orig)
            const target = rewriteMediaText(orig, mode)
            if (rule.media.mediaText !== target) rule.media.mediaText = target
          }
        }
        if (rule.cssRules?.length) walk(rule.cssRules)
      }
    }
    try { walk(rules) } catch { /* Ignore cross-origin or immutable rules. */ }
  }
}

export function applyFrameTheme(doc, theme) {
  const win = doc?.defaultView
  const root = doc?.documentElement
  if (!win || !root) return
  const mode = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : null
  let state = win.__liFrameTheme
  if (!state) {
    const origMatchMedia = win.matchMedia.bind(win)
    const listeners = new Set()
    state = {
      mode: null,
      applying: false,
      origDark: root.classList.contains('dark'),
      origLight: root.classList.contains('light'),
      origDataTheme: root.getAttribute('data-theme'),
      origColorScheme: root.style.colorScheme,
      origMatchMedia,
      originalMedia: new WeakMap(),
      listeners,
      observer: null,
    }
    win.matchMedia = query => {
      const q = String(query)
      const mql = origMatchMedia(q)
      if (!hasColorSchemeQuery(q)) return mql
      const callbacks = new Set()
      let handler = null
      let lastNotified = null
      let subscribed = false
      const compute = () => (state.mode ? origMatchMedia(rewriteMediaText(q, state.mode)).matches : mql.matches)
      const notify = () => {
        const next = compute()
        if (next === lastNotified) return
        lastNotified = next
        const event = { matches: next, media: mql.media, type: 'change', target: proxy }
        try { handler?.(event) } catch { /* Ignore app listener errors. */ }
        for (const fn of [...callbacks]) {
          try { fn(event) } catch { /* Ignore app listener errors. */ }
        }
      }
      const onNativeChange = () => { if (!state.mode) notify() }
      const syncSubscription = () => {
        const active = Boolean(handler) || callbacks.size > 0
        if (active && !subscribed) {
          subscribed = true
          lastNotified = compute()
          listeners.add(notify)
          mql.addEventListener?.('change', onNativeChange)
        } else if (!active && subscribed) {
          subscribed = false
          listeners.delete(notify)
          mql.removeEventListener?.('change', onNativeChange)
        }
      }
      const proxy = {
        get media() { return mql.media },
        get matches() { return compute() },
        get onchange() { return handler },
        set onchange(fn) { handler = typeof fn === 'function' ? fn : null; syncSubscription() },
        addEventListener(type, fn) { if (type === 'change' && typeof fn === 'function') { callbacks.add(fn); syncSubscription() } },
        removeEventListener(type, fn) { if (type === 'change') { callbacks.delete(fn); syncSubscription() } },
        addListener(fn) { if (typeof fn === 'function') { callbacks.add(fn); syncSubscription() } },
        removeListener(fn) { callbacks.delete(fn); syncSubscription() },
        dispatchEvent() { return true },
      }
      return proxy
    }
    win.__liFrameTheme = state
  }

  const prevMode = state.mode
  state.mode = mode

  function syncDom() {
    if (state.applying) return
    state.applying = true
    try {
      if (!state.mode) {
        if (root.classList.contains('dark') !== state.origDark) root.classList.toggle('dark', state.origDark)
        if (root.classList.contains('light') !== state.origLight) root.classList.toggle('light', state.origLight)
        if (state.origDataTheme === null) {
          if (root.hasAttribute('data-theme')) root.removeAttribute('data-theme')
        } else if (root.getAttribute('data-theme') !== state.origDataTheme) {
          root.setAttribute('data-theme', state.origDataTheme)
        }
        if (root.style.colorScheme !== state.origColorScheme) root.style.colorScheme = state.origColorScheme
      } else {
        const isDark = state.mode === 'dark'
        if (root.style.colorScheme !== state.mode) root.style.colorScheme = state.mode
        if (root.classList.contains('dark') !== isDark) root.classList.toggle('dark', isDark)
        if (state.origLight || root.classList.contains('light')) {
          if (root.classList.contains('light') !== !isDark) root.classList.toggle('light', !isDark)
        }
        const curDt = root.getAttribute('data-theme')
        if (isDark) {
          if (curDt !== 'dark') root.setAttribute('data-theme', 'dark')
        } else if (state.origDataTheme === null) {
          if (curDt === 'dark' || curDt === 'light') root.removeAttribute('data-theme')
        } else if (curDt !== 'light' && (state.origDataTheme === 'light' || state.origDataTheme === 'dark')) {
          root.setAttribute('data-theme', 'light')
        }
      }
      syncMediaRules(doc, state.mode, state.originalMedia)
    } finally {
      state.observer?.takeRecords()
      state.applying = false
    }
  }

  if (mode && !state.observer) {
    state.observer = new win.MutationObserver(() => {
      if (state.mode && !state.applying) syncDom()
    })
    state.observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] })
  } else if (!mode && state.observer) {
    state.observer.disconnect()
    state.observer = null
  }

  syncDom()
  if (prevMode !== mode) {
    for (const notify of [...state.listeners]) notify()
  }
}

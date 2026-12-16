// Sandbox mode only. Loaded first in <head>, before app scripts. Tags this frame's same-origin
// fetch and XHR requests with a server-issued session tag kept in window.name, so each live frame
// (and its reloads) has its own fake records, refuses service-worker registration, and removes a worker
// left registered on this origin by an earlier run.
// Guardrail: see docs/decisions/sandbox-declarative.md
;(() => {
  const workers = navigator.serviceWorker
  if (workers) {
    const unregisterAll = () => workers.getRegistrations().then(list => Promise.all(list.map(registration => registration.unregister())))
    // A page an old worker controls could have its calls answered or copied by that worker. Stop parsing
    // before any app script runs, remove every registration, and load the page again uncontrolled once
    // none remain (so sibling frames whose peer already unregistered the worker also reload).
    if (workers.controller) {
      window.stop()
      document.documentElement.replaceChildren()
      unregisterAll().then(() => workers.getRegistrations()).then(left => { if (!left.length) location.reload() }, () => {})
      return
    }
    void unregisterAll().catch(() => {})
  }
  const issued = '__LATHE_SANDBOX_TAG__'
  const header = 'x-lathe-sandbox'
  const mark = '#lathe-sandbox='
  const epoch = issued.split('.').slice(0, 2).join('.') + '.'
  const at = window.name.indexOf(mark)
  const base = at < 0 ? window.name : window.name.slice(0, at)
  const prior = at < 0 ? '' : window.name.slice(at + mark.length)
  const tag = prior.startsWith(epoch) ? prior : issued
  window.name = base + mark + tag
  const sameOrigin = url => {
    try { return new URL(url, location.href).origin === location.origin } catch { return false }
  }
  const nativeFetch = window.fetch
  window.fetch = function (input, init) {
    const request = new Request(input, init)
    if (sameOrigin(request.url)) request.headers.set(header, tag)
    return nativeFetch.call(this, request)
  }
  const open = XMLHttpRequest.prototype.open
  const send = XMLHttpRequest.prototype.send
  const urls = new WeakMap()
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    urls.set(this, String(url))
    return open.call(this, method, url, ...rest)
  }
  XMLHttpRequest.prototype.send = function (body) {
    if (sameOrigin(urls.get(this))) this.setRequestHeader(header, tag)
    return send.call(this, body)
  }
  if (workers) {
    const refuse = () => Promise.reject(new DOMException('Sandbox mode refuses service workers', 'SecurityError'))
    Object.defineProperty(workers, 'register', { value: refuse, configurable: false })
  }
})()

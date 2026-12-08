// A disposable HTTP app whose HMR client uses its page's origin.
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
const sockets = new Set()
const paths = []
const server = createServer((req, res) => {
  paths.push(req.url)
  if (req.url === '/paths') return res.end(JSON.stringify(paths))
  if (req.url === '/session') {
    if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host) return res.writeHead(403).end()
    return res.writeHead(200, { 'set-cookie': 'signedIn=yes; HttpOnly; SameSite=Strict; Path=/' }).end()
  }
  if (req.url === '/hmr-update') {
    for (const socket of sockets) socket.write(Buffer.from([0x81, 3, 110, 101, 119]))
    return res.end()
  }
  if (req.url === '/hmr.js') {
    return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`
      const socket = new WebSocket('ws://' + location.host + '/hmr')
      socket.onopen = () => document.body.dataset.connected = 'yes'
      socket.onmessage = event => document.querySelector('output').textContent = event.data
      document.querySelector('button').onclick = () => document.querySelector('[role=menu]').hidden = false
    `)
  }
  if (req.url === '/protected') return res.writeHead(302, { location: '/login' }).end()
  const title = req.url === '/checkout' ? 'Checkout' : req.url === '/login' ? 'Login' : 'Home'
  res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY',
    'content-security-policy': "script-src 'self'; frame-ancestors 'none'; object-src 'none'", 'x-content-type-options': 'nosniff' })
  res.end(`<!doctype html><html><body><main><h1 data-inspector-target="title" style="font-size:20px">${title}</h1>
    <p>${req.headers.cookie?.includes('signedIn=yes') ? 'Signed in' : 'Guest'}</p><output>old</output>
    <a href="/checkout">Checkout</a><a href="/confirm">Confirm</a><a href="/logout">Logout</a>
    <button aria-haspopup="menu">Options</button><div role="menu" aria-label="Options" hidden><span role="menuitem">Details</span></div>
    </main><script src="/hmr.js"></script></body></html>`)
})
server.on('upgrade', (req, socket) => {
  if (req.url !== '/hmr' || req.headers.origin !== 'http://' + req.headers.host) return socket.destroy()
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  sockets.add(socket)
  const forget = () => { sockets.delete(socket); socket.destroy() }
  socket.on('error', forget)
  socket.on('end', forget)
  socket.on('close', forget)
})
server.listen(Number(process.env.PORT), '127.0.0.1')

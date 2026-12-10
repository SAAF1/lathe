// A disposable app whose /account screen needs a session cookie. The page also
// shows a localStorage value so a test can see shared web storage arrive.
import { createServer } from 'node:http'
const page = body => '<!doctype html><html><body><main>' + body + '</main></body></html>'
createServer((req, res) => {
  const url = new URL(req.url, 'http://app.invalid')
  const signedIn = /(?:^|;\s*)session=sample(?:;|$)/.test(req.headers.cookie ?? '')
  if (url.pathname === '/account' && !signedIn) return res.writeHead(302, { location: '/login?next=/account' }).end()
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  if (url.pathname === '/account') return res.end(page('<h1>Account</h1><p id="profile"></p>' +
    '<script>document.getElementById("profile").textContent = "Profile: " + (localStorage.getItem("profile") || "none")</script>'))
  if (url.pathname === '/login') return res.end(page('<h1>Sign in</h1><form><input type="password" aria-label="Password"></form>'))
  res.end(page('<h1>Home</h1><a href="/account">Account</a>'))
}).listen(Number(process.env.PORT), '127.0.0.1')

// Run a fixture's own webpack-dev-server from the fixture directory (the helper verifies the listener's cwd).
// Usage: node webpack-runner.mjs <devtool> <port>
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [devtool, port] = process.argv.slice(2)
const require = createRequire(join(process.cwd(), 'package.json'))
const webpack = require('webpack')
const WebpackDevServer = require('webpack-dev-server')
const config = require(join(process.cwd(), 'webpack.config.js'))(devtool === 'false' ? false : devtool)
const compiler = webpack(config)
const server = new WebpackDevServer({
  port: Number(port), host: '127.0.0.1', hot: true, liveReload: false, allowedHosts: 'all',
  client: { overlay: false, logging: 'none' },
}, compiler)
await server.start()
console.log('webpack listening on ' + port)
const stop = () => server.stop().finally(() => compiler.close(() => process.exit(0)))
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

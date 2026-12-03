/** Plain-Node stand-in for the `electron` module so the real updater and coordinator run without a display. */
const Module = require('node:module')
const noop = () => undefined
const app = new Proxy({ isPackaged: true, name: 'channel-qualification', getVersion: () => '0.0.0', getAppPath: () => process.cwd(),
  getPath: () => process.cwd(), whenReady: () => Promise.resolve(), on: noop, once: noop, off: noop, quit: noop, relaunch: noop }, {
  get: (target, key) => (key in target ? target[key] : noop),
})
const http = require('node:http')
// Node http stands in for Electron's net module; the loopback feeds are plain HTTP.
const net = { request: ({ session, redirect, ...options }) => http.request(options) }
const session = { fromPartition: () => ({}) }
const stub = { app, net, session, ipcMain: {}, BrowserWindow: class {} }
const load = Module._load
Module._load = function patched(request, ...rest) { return request === 'electron' ? stub : load.call(this, request, ...rest) }
module.exports = stub

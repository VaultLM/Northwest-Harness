import { createRequire } from 'node:module'
const stub = createRequire(import.meta.url)('./electron-stub.cjs')
export const { app, net, session, ipcMain, BrowserWindow } = stub
export default stub

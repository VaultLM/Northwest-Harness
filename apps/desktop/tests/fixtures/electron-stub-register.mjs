import { register } from 'node:module'
import './electron-stub.cjs'
register('./electron-stub-hooks.mjs', import.meta.url)

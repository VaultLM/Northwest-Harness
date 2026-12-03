/** Fail when a shipped Windows executable or DLL imports a Visual C++ runtime library it does not ship beside it. */
import { resolve } from 'node:path'
import { findRuntimeImporters, findUnresolvedRuntimeImports } from './windows-runtime-libraries.mjs'

const root = process.argv[2]
if (root === undefined) throw new Error('usage: node check-windows-runtime-libraries.mjs <unpacked app directory>')
const importers = findRuntimeImporters(resolve(root))
const unresolved = findUnresolvedRuntimeImports(root)
console.log(`runtime imports checked: ${String(importers.length)} in ${String(new Set(importers.map(entry => entry.file)).size)} files`)
if (unresolved.length > 0) {
  for (const line of unresolved) console.error(line)
  console.error(`FAIL: ${String(unresolved.length)} unresolved runtime imports`)
  process.exitCode = 1
} else console.log('OK: every importer has a runtime copy beside it or its host executable')

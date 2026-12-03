import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WINDOWS_RUNTIME_LIBRARIES,
  ensureRuntimeLibraries,
  findUnresolvedRuntimeImports,
  readPeImports,
} from '../scripts/windows-runtime-libraries.mjs'

/** Build a minimal x64 PE image whose import table names the given DLLs. */
function peImage(imports: string[]): Buffer {
  const buffer = Buffer.alloc(0x400)
  buffer.write('MZ', 0, 'latin1')
  buffer.writeUInt32LE(0x80, 0x3c)
  buffer.write('PE\0\0', 0x80, 'latin1')
  buffer.writeUInt16LE(1, 0x80 + 6)
  buffer.writeUInt16LE(240, 0x80 + 20)
  buffer.writeUInt16LE(0x20b, 0x80 + 24)
  const directories = 0x80 + 24 + 112
  buffer.writeUInt32LE(0x1000, directories + 8)
  const section = 0x80 + 24 + 240
  buffer.writeUInt32LE(0x1000, section + 8)
  buffer.writeUInt32LE(0x1000, section + 12)
  buffer.writeUInt32LE(0x300, section + 16)
  buffer.writeUInt32LE(0x100, section + 20)
  // Section raw data starts at 0x100 and maps to RVA 0x1000.
  let names = 0x100 + (imports.length + 1) * 20
  imports.forEach((name, index) => {
    buffer.writeUInt32LE(0x1000 + names - 0x100, 0x100 + index * 20 + 12)
    names += buffer.write(`${name}\0`, names, 'latin1')
  })
  return buffer
}

describe('Windows runtime library placement', () => {
  let root: string
  let system32: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'runtime-tree-'))
    system32 = await mkdtemp(join(tmpdir(), 'runtime-system32-'))
    for (const name of WINDOWS_RUNTIME_LIBRARIES) await writeFile(join(system32, name), 'library')
    await writeFile(join(root, 'App.exe'), peImage(['kernel32.dll', 'vcruntime140.dll']))
    await mkdir(join(root, 'office', 'bin'), { recursive: true })
    await mkdir(join(root, 'office', 'program'), { recursive: true })
    await writeFile(join(root, 'office', 'bin', 'office.exe'), peImage(['MSVCP140.dll']))
    await writeFile(join(root, 'office', 'program', 'core.dll'), peImage(['vcruntime140_1.dll']))
    await mkdir(join(root, 'python', 'lib'), { recursive: true })
    await writeFile(join(root, 'python', 'python.exe'), peImage(['kernel32.dll']))
    await writeFile(join(root, 'python', 'lib', 'module.pyd'), peImage(['msvcp140.dll']))
    await mkdir(join(root, 'addon', 'deep'), { recursive: true })
    await writeFile(join(root, 'addon', 'deep', 'native.node'), peImage(['vcruntime140.dll']))
    await mkdir(join(root, 'plain'), { recursive: true })
    await writeFile(join(root, 'plain', 'other.dll'), peImage(['kernel32.dll']))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(system32, { recursive: true, force: true })
  })

  it('reads static imports and ignores files that are not PE images', async () => {
    expect(readPeImports(join(root, 'App.exe'))).toEqual(['kernel32.dll', 'vcruntime140.dll'])
    await writeFile(join(root, 'text.dll'), 'not a PE')
    expect(readPeImports(join(root, 'text.dll'))).toBeUndefined()
  })

  it('reports every importer that has no copy beside it or its host executable', () => {
    const unresolved = findUnresolvedRuntimeImports(root)
    expect(unresolved).toHaveLength(5)
    expect(unresolved.join('\n')).toMatch(/office[\\/]bin[\\/]office\.exe imports msvcp140\.dll/)
    expect(unresolved.join('\n')).toMatch(/python[\\/]lib[\\/]module\.pyd imports msvcp140\.dll/)
  })

  it('copies the runtime into importer directories and the host directory of hosted modules', async () => {
    const directories = ensureRuntimeLibraries(root, system32)
    expect(directories.map(directory => directory.slice(root.length + 1)).sort()).toEqual([
      '', join('addon', 'deep'), join('office', 'bin'), join('office', 'program'), 'python',
    ].sort())
    for (const directory of [root, join(root, 'addon', 'deep'), join(root, 'office', 'bin'), join(root, 'office', 'program'), join(root, 'python')]) {
      const shipped = (await readdir(directory)).filter(name => WINDOWS_RUNTIME_LIBRARIES.includes(name))
      expect(shipped.sort()).toEqual([...WINDOWS_RUNTIME_LIBRARIES].sort())
    }
    expect(await readdir(join(root, 'plain'))).toEqual(['other.dll'])
    expect(findUnresolvedRuntimeImports(root)).toEqual([])
  })

  it('fails when the build machine lacks a library', async () => {
    await rm(join(system32, 'msvcp140_2.dll'))
    expect(() => ensureRuntimeLibraries(root, system32)).toThrow(/Cannot bundle msvcp140_2\.dll/)
  })
})

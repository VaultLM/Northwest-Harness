import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { resolveWindowsRuntimeExtraFiles } from '../scripts/electron-builder-config.mjs'

const REQUIRED = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll']

describe('Windows runtime libraries', () => {
  let systemRoot: string
  let emptyRoot: string

  beforeAll(async () => {
    systemRoot = await mkdtemp(join(tmpdir(), 'windows-root-'))
    emptyRoot = await mkdtemp(join(tmpdir(), 'windows-empty-'))
    await mkdir(join(systemRoot, 'System32'))
    for (const name of REQUIRED) await writeFile(join(systemRoot, 'System32', name), '')
  })

  afterAll(async () => {
    await rm(systemRoot, { recursive: true, force: true })
    await rm(emptyRoot, { recursive: true, force: true })
  })

  it('copies every library next to the executable when building for Windows on Windows', () => {
    const files = resolveWindowsRuntimeExtraFiles('win32', 'win32', systemRoot)
    expect(files.map(file => basename(file.from))).toEqual(REQUIRED)
    expect(files.every(file => file.to === '.')).toBe(true)
  })

  it('adds nothing for other targets or non-Windows build hosts', () => {
    expect(resolveWindowsRuntimeExtraFiles('darwin', 'win32', systemRoot)).toEqual([])
    expect(resolveWindowsRuntimeExtraFiles('win32', 'linux', systemRoot)).toEqual([])
  })

  it('fails when the build machine lacks a library', () => {
    expect(() => resolveWindowsRuntimeExtraFiles('win32', 'win32', emptyRoot)).toThrow(/Cannot bundle vcruntime140\.dll/)
  })
})

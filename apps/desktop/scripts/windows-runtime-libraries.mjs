import { closeSync, copyFileSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'

/**
 * Visual C++ runtime libraries that shipped executables and native modules import. A clean Windows
 * install does not include them, and Windows resolves a dependency from the loading executable's own
 * directory before System32, so each directory that loads them ships its own copies.
 */
export const WINDOWS_RUNTIME_LIBRARIES = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll']

const RUNTIME_SET = new Set(WINDOWS_RUNTIME_LIBRARIES)
const PE_EXTENSIONS = new Set(['.exe', '.dll', '.node', '.pyd'])
/** Python extension modules resolve dependencies from the python.exe directory, unlike DLLs and Node addons, which resolve from their own. */
const HOSTED_EXTENSIONS = new Set(['.pyd'])

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length)
  const read = readSync(fd, buffer, 0, length, position)
  return read === length ? buffer : buffer.subarray(0, read)
}

function cString(fd, position) {
  const bytes = readAt(fd, position, 260)
  const end = bytes.indexOf(0)
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString('latin1')
}

/**
 * Read the DLL names a PE file imports, statically or delay-loaded.
 * @param {string} file - Path of the candidate file.
 * @returns {string[] | undefined} Lowercase imported names, or undefined when the file is not a PE image.
 */
export function readPeImports(file) {
  const fd = openSync(file, 'r')
  try {
    const dos = readAt(fd, 0, 64)
    if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return undefined
    const peOffset = dos.readUInt32LE(0x3c)
    const header = readAt(fd, peOffset, 24 + 240)
    if (header.length < 24 || header.readUInt32LE(0) !== 0x4550) return undefined
    const sectionCount = header.readUInt16LE(6)
    const optionalSize = header.readUInt16LE(20)
    const magic = header.readUInt16LE(24)
    const directories = 24 + (magic === 0x20b ? 112 : 96)
    if (directories + 8 * 14 > header.length) return undefined
    const importRva = header.readUInt32LE(directories + 8)
    const delayRva = header.readUInt32LE(directories + 13 * 8)
    const sectionTable = readAt(fd, peOffset + 24 + optionalSize, sectionCount * 40)
    const sections = []
    for (let index = 0; index < sectionCount; index++) {
      const base = index * 40
      sections.push({
        virtualAddress: sectionTable.readUInt32LE(base + 12),
        size: Math.max(sectionTable.readUInt32LE(base + 8), sectionTable.readUInt32LE(base + 16)),
        raw: sectionTable.readUInt32LE(base + 20),
      })
    }
    const offsetOf = rva => {
      for (const section of sections) {
        if (rva >= section.virtualAddress && rva < section.virtualAddress + section.size) return rva - section.virtualAddress + section.raw
      }
      return -1
    }
    const names = []
    const walk = (rva, entrySize, nameField) => {
      if (rva === 0) return
      for (let offset = offsetOf(rva); offset > 0; offset += entrySize) {
        const entry = readAt(fd, offset, entrySize)
        const nameRva = entry.length === entrySize ? entry.readUInt32LE(nameField) : 0
        if (nameRva === 0) return
        const nameOffset = offsetOf(nameRva)
        if (nameOffset < 0) return
        names.push(cString(fd, nameOffset).toLowerCase())
      }
    }
    walk(importRva, 20, 12)
    walk(delayRva, 32, 4)
    return names
  } finally {
    closeSync(fd)
  }
}

function* walkFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) yield* walkFiles(path)
    else if (PE_EXTENSIONS.has(extname(entry.name).toLowerCase())) yield path
  }
}

function hostDirectory(root, file, hasExecutable) {
  let directory = dirname(file)
  while (!hasExecutable(directory) && directory !== root && directory !== dirname(directory)) directory = dirname(directory)
  return directory
}

/**
 * Find every shipped PE file that imports a runtime library, and where it resolves that library from.
 * Executables, DLLs and Node addons resolve from their own directory; `.pyd` modules resolve from the
 * nearest directory at or above them that holds an executable.
 * @param {string} root - Unpacked application directory.
 * @returns {{ file: string, library: string, directories: string[] }[]} One entry per file and imported runtime library.
 */
export function findRuntimeImporters(root) {
  const resolvedRoot = resolve(root)
  const executableDirectories = new Map()
  const hasExecutable = directory => {
    if (!executableDirectories.has(directory)) {
      executableDirectories.set(directory, readdirSync(directory).some(name => extname(name).toLowerCase() === '.exe'))
    }
    return executableDirectories.get(directory)
  }
  const importers = []
  for (const file of walkFiles(resolvedRoot)) {
    let imports
    try {
      imports = readPeImports(file)
    } catch {
      continue
    }
    if (imports === undefined) continue
    const host = HOSTED_EXTENSIONS.has(extname(file).toLowerCase()) ? hostDirectory(resolvedRoot, file, hasExecutable) : dirname(file)
    for (const library of new Set(imports.filter(name => RUNTIME_SET.has(name)))) {
      importers.push({ file, library, directories: [...new Set([dirname(file), host])] })
    }
  }
  return importers
}

/**
 * List runtime imports that have no copy in the importer's own directory or its host executable directory.
 * @param {string} root - Unpacked application directory.
 * @returns {string[]} One description per unresolved import; empty when the tree is self-contained.
 */
export function findUnresolvedRuntimeImports(root) {
  return findRuntimeImporters(root)
    .filter(({ library, directories }) => !directories.some(directory => existsSync(join(directory, library))))
    .map(({ file, library }) => `${relative(resolve(root), file)} imports ${library} with no copy beside it or its host executable`)
}

/**
 * Copy runtime libraries into every directory whose executables or DLLs import them and lack a copy.
 * @param {string} root - Unpacked application directory.
 * @param {string} system32 - Directory the libraries are copied from.
 * @returns {string[]} Directories that received libraries.
 */
export function installRuntimeLibraries(root, system32) {
  const targets = new Map()
  for (const { file, library, directories } of findRuntimeImporters(root)) {
    // Own directory for executables, DLLs and Node addons, host executable directory for Python modules.
    const target = HOSTED_EXTENSIONS.has(extname(file).toLowerCase()) ? directories.at(-1) : directories[0]
    if (existsSync(join(target, library))) continue
    targets.set(target, (targets.get(target) ?? new Set()).add(library))
  }
  for (const [directory, libraries] of targets) {
    // A runtime library imports its siblings, so a directory that needs one receives the whole set.
    for (const library of libraries.size > 0 ? WINDOWS_RUNTIME_LIBRARIES : []) {
      const destination = join(directory, library)
      if (existsSync(destination)) continue
      const source = join(system32, library)
      if (!existsSync(source) || !statSync(source).isFile()) {
        throw new Error(`Cannot bundle ${library}: ${source} does not exist. Install the Visual C++ 2015-2022 x64 redistributable on the build machine.`)
      }
      copyFileSync(source, destination)
    }
  }
  return [...targets.keys()]
}

/**
 * Install missing runtime libraries into an unpacked Windows application and fail if any import stays unresolved.
 * @param {string} root - Unpacked application directory.
 * @param {string} system32 - Directory the libraries are copied from.
 * @returns {string[]} Directories that received libraries.
 */
export function ensureRuntimeLibraries(root, system32) {
  const directories = installRuntimeLibraries(root, system32)
  const unresolved = findUnresolvedRuntimeImports(root)
  if (unresolved.length > 0) {
    throw new Error(`Windows runtime libraries missing:\n${unresolved.slice(0, 20).join('\n')}${unresolved.length > 20 ? `\n...and ${String(unresolved.length - 20)} more` : ''}`)
  }
  return directories
}

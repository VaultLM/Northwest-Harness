/** Visual C++ runtime libraries shipped beside every executable that loads them. */
export const WINDOWS_RUNTIME_LIBRARIES: readonly string[]

/**
 * Read the DLL names a PE file imports.
 * @param file - Candidate file.
 * @returns Lowercase imported names, or undefined when the file is not a PE image.
 */
export function readPeImports(file: string): string[] | undefined

/** One runtime import and the directories that may satisfy it. */
export interface RuntimeImporter {
  readonly file: string
  readonly library: string
  readonly directories: string[]
}

/** Find shipped PE files that import a runtime library. */
export function findRuntimeImporters(root: string): RuntimeImporter[]

/** List runtime imports with no copy beside the importer or its host executable. */
export function findUnresolvedRuntimeImports(root: string): string[]

/** Copy the runtime libraries into every directory that needs them; returns those directories. */
export function installRuntimeLibraries(root: string, system32: string): string[]

/** Install missing runtime libraries and throw when any import stays unresolved. */
export function ensureRuntimeLibraries(root: string, system32: string): string[]

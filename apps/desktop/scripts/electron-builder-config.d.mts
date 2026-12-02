/** Import the factory without evaluating an ordinary release configuration. */
export { createElectronBuilderConfig } from '../electron-builder.config.mjs'

/**
 * Resolve the Visual C++ runtime libraries copied next to the Windows executable.
 * @param platform - Packaging target platform.
 * @param hostPlatform - Build-host platform; libraries are only copied when building on Windows.
 * @param systemRoot - Windows directory holding System32.
 * @returns electron-builder extraFiles entries.
 */
export function resolveWindowsRuntimeExtraFiles(platform: string, hostPlatform?: string, systemRoot?: string): readonly { readonly from: string, readonly to: '.' }[]

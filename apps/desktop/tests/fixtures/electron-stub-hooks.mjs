/** ESM resolution hook mapping `electron` to a data module exporting the stub's `app`. */
export function resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: new URL('./electron-stub-esm.mjs', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
}

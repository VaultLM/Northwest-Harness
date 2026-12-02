/**
 * Where a route's browser sign-in is stored (`llm-pi-ai` owns the record format).
 *
 * @module dsh-client-ui-settings-models/client/sign-in-key
 */

/**
 * The credential record key of a route's browser sign-in.
 * @param provider - route id.
 * @returns the `<scope>/<id>` key the authorization namespace addresses.
 */
export function deviceSignInKey(provider: string): string {
  return `llm-pi-ai-device/${provider}`
}

/**
 * Browser-safe failure vocabulary of the configuration surfaces this package
 * serves. The redacted views themselves live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because a
     * read-only source shadows the reference. The details name only the
     * reference, never the value.
     */
    'credential/rejected': { readonly ref: string }
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

/** Result of opening or revealing one locally authored Agent preset directory. */
export type AgentPresetDirectoryOpenValue =
  | { readonly opened: true }
  | { readonly opened: false; readonly path: string }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No authorization flow is registered for the key, or the deployment mounts no authorization seam. */
    'authorization/unavailable': { readonly key: string }
  }
}

/** What a flow asked the human to do, as a configuration page shows it. Never carries a secret. */
export interface AuthorizationNoticeValue {
  readonly message: string
  /** A page the human must open to continue. */
  readonly url?: string
  /** A short code the human must enter on that page. */
  readonly code?: string
}

/** One key's authorization state, polled by a configuration page. */
export interface AuthorizationStatusValue {
  /** Whether a flow is registered for this key right now. */
  readonly available: boolean
  /** User-facing name of what the flow authorizes, when available. */
  readonly label?: string
  /** Whether a record is stored for the key. */
  readonly signedIn: boolean
  /** Whether an attempt is running. */
  readonly inFlight: boolean
  /** The latest instruction from the running or last attempt. */
  readonly notice?: AuthorizationNoticeValue
  /** How the last attempt ended; absent while one is running or none has run. */
  readonly outcome?: 'authorized' | 'cancelled' | 'failed'
  /** Why the last attempt failed. */
  readonly error?: string
}

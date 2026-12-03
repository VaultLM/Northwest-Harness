/**
 * Browser sign-in controls for a route that offers it: the status line, the
 * Sign in button, the code and approval link while one is pending, and Sign
 * out. The flow runs on the Host; this component only starts it, shows what it
 * asks the human to do, and polls its state, because the Remote transport has
 * no event for it.
 *
 * @module dsh-client-ui-settings-models/client/DeviceSignIn
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { AuthorizationStatusValue } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelsOperations } from './operations.ts'
import { deviceSignInKey } from './sign-in-key.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** How often a running attempt is re-read. */
const POLL_MS = 1500

export { deviceSignInKey }

/** Props of {@link DeviceSignIn}. */
export interface DeviceSignInProps {
  /** Provider route id. */
  provider: string
  /** Host operations. */
  operations: ModelsOperations
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable the controls (read-only deployment). */
  readOnly: boolean
  /** Called after the signed-in state flips, so joined readiness can refresh. */
  onChange?: () => void
}

/**
 * Render the sign-in controls, or nothing when the Host offers no sign-in for
 * this route (no authorization seam, or a route outside the record grammar).
 * @param props - the route and Host operations.
 * @returns the controls.
 */
export function DeviceSignIn(props: DeviceSignInProps): ReactNode {
  const { operations, t, onChange } = props
  const key = deviceSignInKey(props.provider)
  const [status, setStatus] = useState<AuthorizationStatusValue | undefined>(undefined)
  const [refusal, setRefusal] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const opened = useRef<string | undefined>(undefined)

  const absorb = useCallback((next: AuthorizationStatusValue | string): void => {
    if (typeof next === 'string') { setRefusal(next); return }
    setRefusal(undefined)
    setStatus(next)
  }, [])

  useEffect(() => {
    let stale = false
    setStatus(undefined)
    void operations.authorizationStatus(key).then((outcome) => {
      if (stale || outcome.kind !== 'status') return
      setStatus(outcome.status)
    })
    return () => { stale = true }
  }, [operations, key])

  const signedIn = status?.signedIn
  const reported = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (signedIn === undefined) return
    if (reported.current !== undefined && reported.current !== signedIn) onChange?.()
    reported.current = signedIn
  }, [signedIn, onChange])

  const inFlight = status?.inFlight === true
  useEffect(() => {
    if (!inFlight) return undefined
    const timer = setInterval(() => {
      void operations.authorizationStatus(key).then((outcome) => {
        if (outcome.kind === 'status') setStatus(outcome.status)
      })
    }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [inFlight, operations, key])

  if (status?.available !== true) return null

  const run = async (call: () => ReturnType<ModelsOperations['authorizationStatus']>): Promise<void> => {
    setBusy(true)
    try {
      const outcome = await call()
      absorb(outcome.kind === 'status' ? outcome.status : outcome.message)
      return
    } finally {
      setBusy(false)
    }
  }

  const begin = async (): Promise<void> => {
    opened.current = undefined
    await run(async () => {
      const outcome = await operations.beginAuthorization(key)
      const url = outcome.kind === 'status' ? outcome.status.notice?.url : undefined
      // In the desktop app the window handler hands this to the system browser;
      // in a plain browser the link below is the fallback for a blocked popup.
      if (url !== undefined) {
        opened.current = url
        window.open(url, '_blank', 'noopener')
      }
      return outcome
    })
  }

  const notice = inFlight ? status.notice : undefined
  const failure = refusal ?? (status.outcome === 'failed' ? status.error ?? t('signInFailed') : undefined)
  return (
    <div className={styles['field']} data-testid="device-sign-in">
      <span className={styles['fieldLabel']}>{t('signInLabel')}</span>
      <p className={styles['advancedHint']} role="status">
        {inFlight ? t('signInWaiting') : status.signedIn ? t('signInSignedIn') : t('signInSignedOut')}
      </p>
      {notice === undefined
        ? null
        : (
          <div className={styles['signInPending']}>
            {notice.code === undefined ? null : <code className={styles['signInCode']} aria-label={t('signInCode')}>{notice.code}</code>}
            {notice.url === undefined
              ? null
              : <a className={styles['signInLink']} href={notice.url} target="_blank" rel="noopener noreferrer">{t('signInOpen')}</a>}
          </div>
        )}
      <div className={styles['editorActions']}>
        {inFlight
          ? (
            <button
              type="button"
              className={styles['secondaryButton']}
              disabled={busy}
              onClick={() => { void run(() => operations.cancelAuthorization(key)) }}
            >
              {t('signInCancel')}
            </button>
          )
          : (
            <>
              {status.signedIn
                ? (
                  <button
                    type="button"
                    className={styles['secondaryButton']}
                    disabled={busy || props.readOnly}
                    onClick={() => { void run(() => operations.signOutAuthorization(key)) }}
                  >
                    {t('signOut')}
                  </button>
                )
                : null}
              <button
                type="button"
                className={styles['primaryButton']}
                disabled={busy || props.readOnly}
                onClick={() => { void begin() }}
              >
                {t(status.signedIn ? 'signInAgain' : 'signIn')}
              </button>
            </>
          )}
      </div>
      {failure === undefined ? null : <p className={styles['error']}>{failure}</p>}
    </div>
  )
}

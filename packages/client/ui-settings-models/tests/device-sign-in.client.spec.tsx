// @vitest-environment jsdom
/** The browser sign-in controls on a provider card. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthorizationStatusValue } from '@deepseek-ai/dsh-api-remotes/client'
import { DeviceSignIn, deviceSignInKey } from '../src/client/DeviceSignIn.tsx'
import type { AuthorizationOutcome, ModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = (key: keyof typeof en): string => en[key]
const status = (value: Partial<AuthorizationStatusValue>): AuthorizationOutcome => ({
  kind: 'status',
  status: { available: true, label: 'Northwest Harness', signedIn: false, inFlight: false, ...value },
})

function operationsWith(script: {
  status: AuthorizationOutcome[]
  begin?: AuthorizationOutcome
  signOut?: AuthorizationOutcome
  cancel?: AuthorizationOutcome
}) {
  const calls = {
    status: vi.fn(() => Promise.resolve(script.status.length > 1 ? script.status.shift()! : script.status[0]!)),
    begin: vi.fn(() => Promise.resolve(script.begin!)),
    cancel: vi.fn(() => Promise.resolve(script.cancel!)),
    signOut: vi.fn(() => Promise.resolve(script.signOut!)),
  }
  const operations = {
    authorizationStatus: calls.status,
    beginAuthorization: calls.begin,
    cancelAuthorization: calls.cancel,
    signOutAuthorization: calls.signOut,
  } as unknown as ModelsOperations
  return { operations, calls }
}

describe('DeviceSignIn', () => {
  it('addresses the route record under its own scope', () => {
    expect(deviceSignInKey('vaultai')).toBe('llm-pi-ai-device/vaultai')
  })

  it('renders nothing when the Host offers no sign-in', async () => {
    const { operations, calls } = operationsWith({ status: [status({ available: false })] })
    const { container } = render(<DeviceSignIn provider="vaultai" operations={operations} t={t} readOnly={false} />)
    await waitFor(() => { expect(calls.status).toHaveBeenCalled() })
    expect(container.textContent).toBe('')
  })

  it('opens the approval page on Sign in, shows the code, and flips to signed in once approved', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const pending = status({
      inFlight: true,
      notice: { message: 'Approve it', url: 'http://gw.test/device?user_code=AB12-CD34', code: 'AB12-CD34' },
    })
    const { operations, calls } = operationsWith({
      status: [status({}), pending, status({ signedIn: true, outcome: 'authorized' })],
      begin: pending,
    })
    render(<DeviceSignIn provider="vaultai" operations={operations} t={t} readOnly={false} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }))

    await waitFor(() => { expect(open).toHaveBeenCalledWith('http://gw.test/device?user_code=AB12-CD34', '_blank', 'noopener') })
    expect(calls.begin).toHaveBeenCalledWith('llm-pi-ai-device/vaultai')
    expect(screen.getByLabelText('Sign-in code').textContent).toBe('AB12-CD34')
    expect(screen.getByRole('link', { name: 'Open the approval page' }).getAttribute('href')).toBe('http://gw.test/device?user_code=AB12-CD34')
    expect(screen.getByRole('button', { name: 'Cancel sign-in' })).toBeTruthy()

    // The page polls the running attempt and settles when the Host reports it authorized.
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('Signed in') }, { timeout: 5000 })
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(screen.queryByLabelText('Sign-in code')).toBeNull()
  })

  it('cancels a pending sign-in and signs out a signed-in one', async () => {
    const pending = status({ inFlight: true, notice: { message: 'Approve it', code: 'ZZ99-ZZ99' } })
    const cancelled = render(<DeviceSignIn
      provider="vaultai"
      t={t}
      readOnly={false}
      operations={operationsWith({ status: [pending], cancel: status({ outcome: 'cancelled' }) }).operations}
    />)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel sign-in' }))
    await screen.findByRole('button', { name: 'Sign in' })
    cancelled.unmount()

    const { operations, calls } = operationsWith({ status: [status({ signedIn: true })], signOut: status({}) })
    render(<DeviceSignIn provider="vaultai" operations={operations} t={t} readOnly={false} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await waitFor(() => { expect(calls.signOut).toHaveBeenCalledWith('llm-pi-ai-device/vaultai') })
    await screen.findByRole('button', { name: 'Sign in' })
  })

  it('reports a flipped signed-in state once, never the first reading', async () => {
    const onChange = vi.fn()
    const { operations } = operationsWith({
      status: [status({ inFlight: true, notice: { message: 'Approve it', code: 'AB12-CD34' } }), status({ signedIn: true })],
    })
    render(<DeviceSignIn provider="vaultai" operations={operations} t={t} readOnly={false} onChange={onChange} />)
    await screen.findByLabelText('Sign-in code')
    expect(onChange).not.toHaveBeenCalled()
    await waitFor(() => { expect(onChange).toHaveBeenCalledTimes(1) }, { timeout: 5000 })
  })

  it('shows the Host failure and disables the controls on a read-only deployment', async () => {
    const failed = status({ outcome: 'failed', error: 'the sign-in was denied on the approval page' })
    const { operations } = operationsWith({ status: [failed] })
    render(<DeviceSignIn provider="vaultai" operations={operations} t={t} readOnly />)
    await screen.findByText('the sign-in was denied on the approval page')
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

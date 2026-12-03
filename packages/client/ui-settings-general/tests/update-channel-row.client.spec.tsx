// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { UpdateChannelRow, type UpdateChannelRowProps } from '../src/client/UpdateChannelRow.tsx'

afterEach(cleanup)

const t = (key: string) => key

function mount(choice: { channel: 'main' | 'beta'; available: boolean }) {
  const set = vi.fn(async () => {})
  const bridge = { get: async () => choice, set }
  render(<UpdateChannelRow {...({ t, bridge } as unknown as UpdateChannelRowProps)} />)
  return { set }
}

describe('UpdateChannelRow', () => {
  it('shows the saved channel and saves a different choice', async () => {
    const { set } = mount({ channel: 'main', available: true })
    const trigger = await screen.findByRole('button', { name: /update\.channel\.main/ })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByText('update.channel.beta'))
    await waitFor(() => { expect(set).toHaveBeenCalledWith('beta') })
    expect(screen.getByRole('button', { name: /update\.channel\.beta/ })).toBeDefined()
  })

  it('renders nothing when this build cannot offer a choice', async () => {
    const { set } = mount({ channel: 'main', available: false })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(screen.queryByText('update.channel.title')).toBeNull()
    expect(set).not.toHaveBeenCalled()
  })
})

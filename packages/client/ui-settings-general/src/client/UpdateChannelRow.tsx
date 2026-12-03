/** Update channel preference row in the General section; shown only where the Desktop shell offers a choice. */
import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconChevronDownOutline14, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DesktopUpdateChannel, DesktopUpdateChannelBridge } from './desktop-update-bridge.ts'
import css from './UpdateChannelRow.module.css'

/** Injected carrier face for the channel choice. */
export interface UpdateChannelRowInjected {
  readonly bridge: DesktopUpdateChannelBridge
}

/** Full component props: runtime share, locale seat, and the carrier. */
export type UpdateChannelRowProps =
  PropsRuntime<'settings.general.item'> & PropsLocale<'settings'> & UpdateChannelRowInjected

/**
 * @param props - composed slot props.
 * @returns The row, or nothing until the shell reports that a choice is available.
 */
export function UpdateChannelRow({ t, bridge }: UpdateChannelRowProps) {
  const [choice, setChoice] = useState<{ channel: DesktopUpdateChannel; available: boolean } | undefined>()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    void bridge.get().then((value) => { if (live) setChoice(value) }, () => undefined)
    return () => { live = false }
  }, [bridge])
  if (choice === undefined || !choice.available) return null
  const label = (channel: DesktopUpdateChannel): string => t(channel === 'beta' ? 'update.channel.beta' : 'update.channel.main')
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t('update.channel.title')}</div>
        <div className={css.hint}>{t('update.channel.hint')}</div>
      </div>
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        items={(['main', 'beta'] as const).map(id => ({ id, label: label(id) }))}
        selectedId={choice.channel}
        onSelect={(id) => {
          setOpen(false)
          const channel = id as DesktopUpdateChannel
          setChoice({ ...choice, channel })
          void bridge.set(channel).catch(() => { setChoice(choice) })
        }}
        align="end"
        portal
        anchor={(
          <button type="button" className={css.selector} aria-haspopup="menu" aria-expanded={open}
            onClick={() => { setOpen(v => !v) }}>
            {label(choice.channel)}
            <IconChevronDownOutline14 className={css.chevron} />
          </button>
        )}
      />
    </div>
  )
}

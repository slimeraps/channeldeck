import { useState } from 'react'
import type { AccountView } from '@shared/schemas/account'
import type { AnalyticsReport } from '@shared/schemas/analytics'
import { channelSlices, shareLabel } from '@renderer/lib/channelShare'
import { cn } from '@renderer/lib/utils'

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const whole = new Intl.NumberFormat('en-US')

/**
 * All channels only: a donut of how much each channel adds to the total views, with a list
 * beside it. Hidden when fewer than two channels are in the report (one would be 100%).
 */
export function ChannelShare({
  report,
  channels
}: {
  report: AnalyticsReport
  channels: AccountView[]
}): React.JSX.Element | null {
  const [hover, setHover] = useState<number | null>(null)
  if (report.accountId !== 'all' || report.byChannel.length < 2) return null

  const total = report.totals.views
  const slices = channelSlices(report.byChannel, total)
  const channelOf = (id: number) => channels.find((c) => c.id === id)
  const nameOf = (id: number) => channelOf(id)?.channelTitle ?? 'Removed channel'
  const dim = (id: number) => hover !== null && hover !== id

  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="mb-3 text-sm font-semibold">Views by channel</h2>
      {total <= 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">No views in this range.</p>
      ) : (
        <div className="grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6">
          <svg
            viewBox="0 0 42 42"
            className="size-[150px]"
            role="img"
            aria-label={`Views by channel: ${slices
              .map((s) => `${nameOf(s.accountId)} ${shareLabel(s.views, total)}`)
              .join(', ')}`}
            onMouseLeave={() => setHover(null)}
          >
            <g transform="rotate(-90 21 21)" fill="none" strokeWidth={5}>
              {slices.map((s) =>
                s.length > 0 ? (
                  <circle
                    key={s.accountId}
                    cx={21}
                    cy={21}
                    r={15.915}
                    strokeDasharray={`${s.length} ${100 - s.length}`}
                    strokeDashoffset={-s.start}
                    style={{ stroke: channelOf(s.accountId)?.color }}
                    className={cn(
                      'stroke-muted-foreground transition-opacity',
                      dim(s.accountId) && 'opacity-40'
                    )}
                    onMouseEnter={() => setHover(s.accountId)}
                  />
                ) : null
              )}
            </g>
            <text
              x={21}
              y={21.5}
              textAnchor="middle"
              className="fill-foreground font-semibold"
              style={{ fontSize: 6 }}
            >
              {compact.format(total)}
            </text>
            <text
              x={21}
              y={26.5}
              textAnchor="middle"
              className="fill-muted-foreground"
              style={{ fontSize: 3 }}
            >
              views
            </text>
          </svg>
          <ul className="text-sm" onMouseLeave={() => setHover(null)}>
            {slices.map((s) => (
              <li
                key={s.accountId}
                onMouseEnter={() => setHover(s.accountId)}
                className={cn(
                  'grid grid-cols-[10px_minmax(0,1fr)_6rem_3rem] items-center gap-2 border-b py-1.5 transition-opacity last:border-0',
                  dim(s.accountId) && 'opacity-50'
                )}
              >
                <span
                  className="size-2.5 rounded-full bg-muted-foreground"
                  style={{ backgroundColor: channelOf(s.accountId)?.color }}
                  aria-hidden
                />
                <span className="truncate">{nameOf(s.accountId)}</span>
                <span className="text-right tabular-nums">{whole.format(s.views)}</span>
                <span className="text-right tabular-nums text-muted-foreground">
                  {shareLabel(s.views, total)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

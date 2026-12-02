import {
  HEATMAP_BLOCK_LABELS,
  HEATMAP_MIN_COUNT,
  type HeatCell,
  type InsightHeatmap
} from '@shared/schemas/insights'
import { cn } from '@renderer/lib/utils'

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const COLUMN_HEADS = ['12a', '3a', '6a', '9a', '12p', '3p', '6p', '9p']
/** Monday … Sunday, then every day pooled (weekday 0). */
const ROWS = [
  ...DAYS.map((day, i) => ({ label: day.slice(0, 3), weekday: i + 1 })),
  { label: 'All', weekday: 0 }
]

/**
 * Diverging scale around "typical" (1×): blue below, gray around it, pink above. Composited on
 * the dark card (#161d28) and checked per arm (monotone lightness, visible steps, ≥ 2:1 against
 * the card); white text stays ≥ 4.5:1 on every step.
 */
const STEPS: { below: number; color: string; label: string }[] = [
  { below: 0.6, color: '#306cb6', label: 'under 0.6×' },
  { below: 0.85, color: '#285286', label: '0.6–0.85×' },
  { below: 1.2, color: '#263241', label: 'about typical' },
  { below: 1.75, color: '#724e64', label: '1.2–1.75×' },
  { below: Infinity, color: '#9e6681', label: '1.75× or more' }
]

function colorFor(score: number): string {
  return STEPS.find((s) => score < s.below)?.color ?? '#9e6681'
}

function times(x: number): string {
  if (x >= 10) return `${Math.round(x)}×`
  return `${x >= 0.1 ? x.toFixed(1) : x.toFixed(2)}×`
}

function windowName(c: { weekday: number; block: number }): string {
  const day = c.weekday === 0 ? 'Any day' : DAYS[c.weekday - 1]
  return `${day} ${HEATMAP_BLOCK_LABELS[c.block]}`
}

export function PostingHeatmap({
  heat,
  plural,
  one
}: {
  heat: InsightHeatmap
  plural: string
  one: string
}): React.JSX.Element {
  const ruleAt = new Map<string, string[]>()
  for (const r of heat.rules) {
    for (const c of r.cells) {
      const key = `${c.weekday}:${c.block}`
      ruleAt.set(key, [...(ruleAt.get(key) ?? []), r.name])
    }
  }
  const cellAt = new Map(heat.cells.map((c) => [`${c.weekday}:${c.block}`, c]))

  function tooltip(c: HeatCell, rules: string[]): string {
    const base =
      c.count === 0
        ? `${windowName(c)}: nothing posted yet`
        : `${windowName(c)}: ${c.count} ${c.count === 1 ? one : plural}, ${times(c.score ?? 0)} a typical ${one} of the same age` +
          (c.count < HEATMAP_MIN_COUNT ? ' (too few to tell)' : '')
    return rules.length > 0 ? `${base}. Autopost: ${rules.join(', ')}` : base
  }

  return (
    <section className="rounded-xl border bg-card" data-heatmap>
      <div className="border-b px-4 py-3">
        <h3 className="text-sm font-semibold">When you post</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Each square is a weekday and 3-hour window in your time zone. The big number is how those{' '}
          {plural} did against a typical {one} of the same age; the small one is how many. Outlined
          squares have fewer than {HEATMAP_MIN_COUNT}, so they could easily be chance. The last row
          puts every day together.
        </p>
      </div>
      <div className="overflow-x-auto px-4 py-3">
        <div
          className="grid min-w-[560px] gap-0.5"
          style={{ gridTemplateColumns: `2.75rem repeat(${COLUMN_HEADS.length}, minmax(0, 1fr))` }}
          role="grid"
          aria-label="Posting windows"
        >
          <div />
          {COLUMN_HEADS.map((h) => (
            <div key={h} className="pb-1 text-center text-[11px] text-muted-foreground">
              {h}
            </div>
          ))}
          {ROWS.map((row) => (
            <div key={row.label} className="contents" role="row">
              <div
                className={cn(
                  'flex items-center text-xs text-muted-foreground',
                  row.weekday === 0 && 'mt-1.5 font-medium'
                )}
                title={row.weekday === 0 ? 'Each window over every day of the week' : undefined}
              >
                {row.label}
              </div>
              {COLUMN_HEADS.map((_, block) => {
                const key = `${row.weekday}:${block}`
                const c = cellAt.get(key) ?? {
                  weekday: row.weekday,
                  block,
                  count: 0,
                  score: null
                }
                const rules = ruleAt.get(key) ?? []
                const enough = c.count >= HEATMAP_MIN_COUNT
                return (
                  <div
                    key={key}
                    role="gridcell"
                    title={tooltip(c, rules)}
                    aria-label={tooltip(c, rules)}
                    className={cn(
                      row.weekday === 0 && 'mt-1.5',
                      'relative flex h-10 flex-col items-center justify-center rounded-[4px] leading-none',
                      c.count === 0 && 'bg-muted/25',
                      c.count > 0 && !enough && 'border border-dashed border-muted-foreground/40'
                    )}
                    style={
                      enough && c.score !== null
                        ? { backgroundColor: colorFor(c.score) }
                        : undefined
                    }
                  >
                    {c.count > 0 ? (
                      <>
                        <span
                          className={cn(
                            'text-xs tabular-nums',
                            enough ? 'font-medium text-white' : 'text-muted-foreground'
                          )}
                        >
                          {times(c.score ?? 0)}
                        </span>
                        <span
                          className={cn(
                            'mt-0.5 text-[10px] tabular-nums',
                            enough ? 'text-white/75' : 'text-muted-foreground/70'
                          )}
                        >
                          {c.count}
                        </span>
                      </>
                    ) : null}
                    {rules.length > 0 ? (
                      <span
                        className="absolute top-1 right-1 size-1.5 rounded-full bg-foreground ring-2 ring-card"
                        aria-hidden
                      />
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground">
          {STEPS.map((s) => (
            <span key={s.label} className="flex items-center gap-1.5">
              <span
                className="size-3 rounded-[3px]"
                style={{ backgroundColor: s.color }}
                aria-hidden
              />
              {s.label}
            </span>
          ))}
          <span className="flex items-center gap-1.5">
            <span
              className="size-3 rounded-[3px] border border-dashed border-muted-foreground/60"
              aria-hidden
            />
            fewer than {HEATMAP_MIN_COUNT}
          </span>
          {heat.rules.length > 0 ? (
            <span className="flex items-center gap-1.5">
              <span className="size-1.5 rounded-full bg-foreground" aria-hidden />
              an autopost rule posts here
            </span>
          ) : null}
        </div>
      </div>
      <ul className="space-y-1 border-t px-4 py-3 text-sm">
        <li>
          <span className="text-muted-foreground">Best windows so far: </span>
          {heat.best.length > 0
            ? heat.best
                .map((c) => `${windowName(c)} ${times(c.score ?? 0)} (${c.count})`)
                .join(' · ')
            : `none yet. No window with ${HEATMAP_MIN_COUNT} or more ${plural} beats a typical ${one}.`}
        </li>
        {heat.rules.map((r, i) => (
          <li key={`${i}-${r.name}`}>
            <span className="text-muted-foreground">Autopost “{r.name}”: </span>
            {r.score === null
              ? `nothing posted in its windows yet, so there's nothing to compare.`
              : `its windows have done ${times(r.score)} typical over ${r.count} ${r.count === 1 ? one : plural}${r.count < HEATMAP_MIN_COUNT ? ' (too few to tell)' : ''}.`}
          </li>
        ))}
      </ul>
    </section>
  )
}

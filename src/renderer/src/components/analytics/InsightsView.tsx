import { ClipboardCopy, ExternalLink, Lightbulb, Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { AccountView } from '@shared/schemas/account'
import {
  type InsightBreakdown,
  type InsightFinding,
  type InsightFormat,
  type InsightsReport,
  type InsightVideo,
  type InsightWindow,
  BARELY_SHOWN_VIEWS,
  TRAFFIC_LABELS,
  type TrafficGroup
} from '@shared/schemas/insights'
import { PostingHeatmap } from '@renderer/components/analytics/PostingHeatmap'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@renderer/components/ui/select'
import { useInsights, useRefreshInsights } from '@renderer/hooks/useInsights'
import { invoke } from '@renderer/lib/ipc'
import { formatRelative } from '@renderer/lib/time'
import { cn } from '@renderer/lib/utils'

const whole = new Intl.NumberFormat('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

const FORMATS: { value: InsightFormat; label: string }[] = [
  { value: 'shorts', label: 'Shorts' },
  { value: 'videos', label: 'Videos' }
]
const WINDOWS: { value: InsightWindow; label: string }[] = [
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'all', label: 'All time' }
]

function Toggle<T extends string>({
  label,
  options,
  value,
  onChange
}: {
  label: string
  options: { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div className="flex rounded-md border p-0.5" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded px-2.5 py-1 text-xs',
            o.value === value
              ? 'bg-accent font-medium'
              : 'text-muted-foreground hover:text-foreground'
          )}
          aria-pressed={o.value === value}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function StrengthTag({ strength }: { strength: InsightFinding['strength'] }) {
  if (strength === 'common') return null
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
        strength === 'strong' ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'
      )}
      title={
        strength === 'strong'
          ? 'Unlikely to be chance (p < 0.05)'
          : 'Could be chance; worth watching (p < 0.2)'
      }
    >
      {strength === 'strong' ? 'Strong' : 'Possible'}
    </span>
  )
}

function Findings({
  title,
  subtitle,
  findings,
  empty
}: {
  title: string
  subtitle?: string
  findings: InsightFinding[]
  empty: string
}): React.JSX.Element {
  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {subtitle ? <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p> : null}
      </div>
      {findings.length === 0 ? (
        <p className="px-4 py-6 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y">
          {findings.map((f) => (
            <li key={f.text} className="flex items-start gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm">{f.text}</div>
                <div className="text-xs text-muted-foreground">{f.detail}</div>
              </div>
              <StrengthTag strength={f.strength} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function VideoList({ title, videos }: { title: string; videos: InsightVideo[] }) {
  return (
    <section className="rounded-xl border bg-card">
      <h2 className="border-b px-4 py-3 text-sm font-semibold">{title}</h2>
      <ul className="divide-y">
        {videos.map((v) => (
          <li key={v.videoId} className="flex items-center gap-3 px-4 py-2">
            {v.thumbnailUrl ? (
              <img
                src={v.thumbnailUrl}
                alt=""
                className="h-9 w-16 shrink-0 rounded object-cover"
                loading="lazy"
              />
            ) : (
              <div className="h-9 w-16 shrink-0 rounded bg-muted" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <a
                href={`https://www.youtube.com/watch?v=${v.videoId}`}
                target="_blank"
                rel="noreferrer"
                className="group flex items-center gap-1.5 text-sm hover:underline"
              >
                <span className="truncate">{v.title || v.videoId}</span>
                <ExternalLink
                  className="size-3 shrink-0 opacity-0 group-hover:opacity-60"
                  aria-hidden
                />
              </a>
              <div className="text-xs text-muted-foreground">
                {compact.format(v.views)} views · {formatRelative(v.publishedAt)}
                {viewedLabel(v)}
              </div>
              {hookLabel(v) || v.traffic ? (
                <div className="text-xs text-muted-foreground">
                  {[hookLabel(v), topSource(v.traffic)].filter(Boolean).join(' · ')}
                </div>
              ) : null}
            </div>
            <div
              className="shrink-0 text-right"
              title={`${whole.format(Math.round(v.viewsPerDay))} views a day since it went up`}
            >
              <div className="text-sm tabular-nums">{times(v.score)}</div>
              <div className="text-[11px] text-muted-foreground">vs typical</div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** "3.2×", "0.4×", "0.05×" (same as the report's summary). */
function times(x: number): string {
  if (x >= 10) return `${Math.round(x)}×`
  if (x < 0.01) return '<0.01×'
  return `${x >= 0.1 ? x.toFixed(1) : x.toFixed(2)}×`
}

/** " · 73% viewed" or " · watched 1.2× through" (replays). */
function viewedLabel(v: InsightVideo): string {
  const p = v.averageViewPercentage
  if (p === null) return ''
  return p > 100 ? ` · watched ${(p / 100).toFixed(1)}× through` : ` · ${Math.round(p)}% viewed`
}

/** "92% still watching at 3s"; replays can push it past 100%, which reads as an error. */
function hookLabel(v: InsightVideo): string {
  const r = v.retention
  if (!r) return ''
  return r.atHook >= 100
    ? `100%+ still watching at ${r.hookSec}s (replays count)`
    : `${Math.round(r.atHook)}% still watching at ${r.hookSec}s`
}

/** "Mostly the Shorts feed (82%)". */
function topSource(traffic: InsightVideo['traffic']): string {
  if (!traffic) return ''
  const [group, share] = Object.entries(traffic).sort((a, b) => b[1] - a[1])[0] ?? []
  return group && share
    ? `Mostly from ${TRAFFIC_LABELS[group as TrafficGroup]} (${Math.round(share)}%)`
    : ''
}

function Breakdown({ breakdown }: { breakdown: InsightBreakdown }): React.JSX.Element {
  const max = Math.max(...breakdown.rows.map((r) => r.relative), 1)
  return (
    <section className="rounded-xl border bg-card">
      <h3 className="border-b px-4 py-2.5 text-sm font-semibold">{breakdown.title}</h3>
      <table className="w-full text-sm">
        <tbody>
          {breakdown.rows.map((r) => {
            const few = r.count < 3
            return (
              <tr
                key={r.label}
                className={cn('border-b last:border-0', few && 'text-muted-foreground')}
                title={few ? 'Only a few videos: could be chance' : undefined}
              >
                <td className="w-[40%] px-4 py-1.5">{r.label}</td>
                <td className="w-20 px-2 py-1.5 text-right whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {r.count} {r.count === 1 ? 'video' : 'videos'}
                </td>
                <td className="px-4 py-1.5">
                  <div className="flex items-center gap-2">
                    <div className="h-2 flex-1 rounded-full bg-muted">
                      <div
                        className={cn(
                          'h-2 rounded-full',
                          r.relative >= 1.25 && !few
                            ? 'bg-primary'
                            : r.relative <= 0.75 && !few
                              ? 'bg-muted-foreground/60'
                              : 'bg-primary/40'
                        )}
                        style={{ width: `${Math.max(2, (r.relative / max) * 100)}%` }}
                      />
                    </div>
                    <span className="w-14 text-right text-xs tabular-nums">
                      {r.relative.toFixed(1)}×
                    </span>
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}

function Report({ report }: { report: InsightsReport }): React.JSX.Element {
  if (report.notEnough) {
    return (
      <div className="rounded-xl border bg-card px-6 py-12 text-center">
        <Lightbulb className="mx-auto mb-3 size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm">{report.notEnough}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Try a longer time range or the other format.
        </p>
      </div>
    )
  }
  const n = report.groupSize
  const plural = report.format === 'shorts' ? 'Shorts' : 'videos'
  const one = report.format === 'shorts' ? 'Short' : 'video'
  const choices = report.differences.filter((f) => f.about === 'choice')
  const results = report.differences.filter((f) => f.about === 'result')
  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-primary/30 bg-primary/5 px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Lightbulb className="size-4 text-primary" aria-hidden />
          In short
        </h2>
        <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm">
          {report.summary.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
      <p className="text-sm text-muted-foreground">
        Your best {n} and worst {n} of {report.comparedVideos} {plural}. Each is ranked by its views
        compared with your other {plural} of a similar age, so a new {one} doesn’t win just for
        being new and an old one doesn’t lose for being old: 1.0× is typical, 2× is twice the views.
      </p>
      <Findings
        title="What the best do differently: things you decide"
        subtitle="Posting time, length, title, game, layout and the clip behind it."
        findings={choices}
        empty="Nothing you control clearly separates the two groups. Copy for Claude to look at titles and topics."
      />
      {results.length > 0 ? (
        <Findings
          title="How viewers and YouTube responded"
          subtitle={`Results, not settings: they show why the best did well. YouTube shows a ${one} to more people when its first viewers keep watching, so better retention and more views from the feed go together.`}
          findings={results}
          empty=""
        />
      ) : null}
      <div className="grid gap-6 md:grid-cols-2">
        <Findings
          title="What your best have in common"
          findings={report.commonBest}
          empty="Nothing that most of them share and most of your worst don’t."
        />
        <Findings
          title="What your worst have in common"
          findings={report.commonWorst}
          empty="Nothing that most of them share and most of your best don’t."
        />
      </div>
      {report.barelyShown ? (
        <Findings
          title={`Why ${report.barelyShown.count} ${plural} barely got shown`}
          subtitle={`Your ${plural} with fewer than ${BARELY_SHOWN_VIEWS} views compared with all the others, on things you decide.`}
          findings={report.barelyShown.findings}
          empty={`Nothing you decide (time, length, title, game, layout, clip) clearly sets them apart. It may be the topic or the first seconds: Copy for Claude to look at their titles.`}
        />
      ) : null}
      {report.habits.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Both groups are mostly {report.habits.join(', ')}. That’s how you usually post, so it
          doesn’t explain why some do better.
        </p>
      ) : null}
      <div className="grid gap-6 md:grid-cols-2">
        <VideoList title={`Best ${n}`} videos={report.best} />
        <VideoList title={`Worst ${n}`} videos={report.worst} />
      </div>
      {report.heatmap ? <PostingHeatmap heat={report.heatmap} plural={plural} one={one} /> : null}
      {report.breakdowns.length > 0 ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-sm font-semibold">Across all {report.comparedVideos}</h2>
            <p className="text-xs text-muted-foreground">
              How each group of {plural} does compared with a typical {one} of the same age (1.0×).
              Greyed rows have fewer than 3 {plural}, so they could easily be chance.
            </p>
          </div>
          <div className="grid gap-6 md:grid-cols-2">
            {report.breakdowns.map((b) => (
              <Breakdown key={b.key} breakdown={b} />
            ))}
          </div>
        </div>
      ) : null}
      {report.notes.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
          {report.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Looked at your newest {report.scannedVideos} uploads. Private, unlisted and live videos and
        anything under 3 days old are left out. Retention and traffic sources are read for the best
        and worst groups only. “Strong” means unlikely to be chance; “Possible” could still be
        chance. Updated {formatRelative(report.fetchedAt)}; uses about{' '}
        {Math.ceil(report.scannedVideos / 25) + 1} of your daily YouTube units (YouTube Analytics
        has its own quota).
      </p>
    </div>
  )
}

export function InsightsView({ channels }: { channels: AccountView[] }): React.JSX.Element {
  const [picked, setPicked] = useState<number | null>(null)
  const [format, setFormat] = useState<InsightFormat>('shorts')
  const [range, setRange] = useState<InsightWindow>('365')
  const accountId = channels.some((a) => a.id === picked) ? picked : (channels[0]?.id ?? null)
  const report = useInsights(accountId, format, range)
  const refresh = useRefreshInsights()
  const prompt = report.data?.prompt ?? ''

  async function copyPrompt() {
    try {
      await invoke('app:copyText', { text: prompt })
      toast.success('Copied. Paste it into a new chat at claude.ai.')
    } catch {
      toast.error('Couldn’t copy to the clipboard.')
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Select
          value={accountId !== null ? String(accountId) : ''}
          onValueChange={(v) => setPicked(Number(v))}
        >
          <SelectTrigger size="sm" className="w-56">
            <SelectValue placeholder="Channel" />
          </SelectTrigger>
          <SelectContent>
            {channels.map((a) => (
              <SelectItem key={a.id} value={String(a.id)}>
                <span
                  className="size-2.5 rounded-full"
                  style={{ backgroundColor: a.color }}
                  aria-hidden
                />
                {a.channelTitle}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Toggle label="Format" options={FORMATS} value={format} onChange={setFormat} />
        <Toggle label="Published" options={WINDOWS} value={range} onChange={setRange} />
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={!prompt}
            onClick={() => void copyPrompt()}
            title="Copies the best and worst videos with instructions, ready to paste into Claude"
          >
            <ClipboardCopy aria-hidden />
            Copy for Claude
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={accountId === null || refresh.isPending || report.isFetching}
            onClick={() =>
              accountId !== null && refresh.mutate({ accountId, format, window: range })
            }
          >
            <RefreshCw className={cn(refresh.isPending && 'animate-spin')} aria-hidden />
            Refresh
          </Button>
        </div>
      </div>

      {report.isError ? (
        <Alert variant="destructive">
          <AlertDescription>{report.error.message}</AlertDescription>
        </Alert>
      ) : report.data ? (
        <Report report={report.data} />
      ) : (
        <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Reading your videos and their retention…
        </div>
      )}
    </div>
  )
}

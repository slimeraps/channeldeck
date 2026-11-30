import { ExternalLink } from 'lucide-react'
import type { PostListItem } from '@shared/schemas/post'
import { EarlyViewsBadge } from '@renderer/components/queue/EarlyViewsBadge'
import { formatRelative } from '@renderer/lib/time'

/** Published posts this many days old or newer show in "First days". */
const SHOW_DAYS = 8
const MAX_ROWS = 6

/**
 * "First days": posts that went public in the last week, with how their early views compare
 * with the channel's earlier uploads. The Queue's default filter hides published posts, so
 * they're shown here instead. Hidden when there's nothing to show.
 */
export function FirstDays({
  posts,
  nowIso
}: {
  posts: PostListItem[]
  nowIso: string
}): React.JSX.Element | null {
  const since = Date.parse(nowIso) - SHOW_DAYS * 86_400_000
  const rows = posts
    .filter(
      (p) =>
        p.status === 'published' && p.earlyViews && Date.parse(p.earlyViews.publishedAtUtc) >= since
    )
    .sort((a, b) =>
      (b.earlyViews?.publishedAtUtc ?? '').localeCompare(a.earlyViews?.publishedAtUtc ?? '')
    )
    .slice(0, MAX_ROWS)
  if (rows.length === 0) return null
  return (
    <section className="rounded-lg border">
      <div className="border-b px-3 py-2">
        <h2 className="text-sm font-semibold">First days</h2>
        <p className="text-xs text-muted-foreground">
          Views since going public, against your earlier uploads at the same point.
        </p>
      </div>
      <ul className="divide-y">
        {rows.map((p) => (
          <li key={p.id} className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm">
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: p.channelColor }}
              title={p.channelTitle}
              aria-label={p.channelTitle}
            />
            {p.youtubeVideoId && !p.youtubeVideoId.startsWith('DRYRUN-') ? (
              <a
                href={`https://www.youtube.com/watch?v=${p.youtubeVideoId}`}
                target="_blank"
                rel="noreferrer"
                className="group flex min-w-0 items-center gap-1 hover:underline"
              >
                <span className="truncate">{p.title}</span>
                <ExternalLink
                  className="size-3 shrink-0 opacity-0 group-hover:opacity-60"
                  aria-hidden
                />
              </a>
            ) : (
              <span className="truncate">{p.title}</span>
            )}
            <span className="shrink-0 text-xs text-muted-foreground">
              {formatRelative((p.earlyViews as NonNullable<typeof p.earlyViews>).publishedAtUtc)}
            </span>
            <span className="ml-auto" />
            <EarlyViewsBadge
              early={p.earlyViews as NonNullable<typeof p.earlyViews>}
              isShort={p.isShort}
            />
          </li>
        ))}
      </ul>
    </section>
  )
}

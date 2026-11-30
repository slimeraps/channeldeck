import { Eye, TrendingDown, TrendingUp } from 'lucide-react'
import type { EarlyViews } from '@shared/schemas/earlyViews'
import { earlyViewsLabel, earlyViewsTitle } from '@renderer/lib/earlyViews'
import { cn } from '@renderer/lib/utils'

/** "Taking off 2.4× at 24h", "Slow start 0.2× at 3h", "Typical at 24h", or "312 views at 1h". */
export function EarlyViewsBadge({
  early,
  isShort
}: {
  early: EarlyViews
  isShort: boolean
}): React.JSX.Element {
  const { verdict } = early
  const Icon = verdict === 'taking_off' ? TrendingUp : verdict === 'slow' ? TrendingDown : Eye
  return (
    <span
      className={cn(
        'inline-flex h-4 shrink-0 items-center gap-1 rounded-md border px-1 text-[10px] font-medium whitespace-nowrap',
        verdict === 'taking_off' && 'border-emerald-500/50 text-emerald-300',
        verdict === 'slow' && 'border-amber-500/50 text-amber-300',
        (verdict === 'typical' || verdict === 'learning') && 'text-muted-foreground'
      )}
      title={earlyViewsTitle(early, isShort)}
    >
      <Icon className="size-3" aria-hidden />
      {earlyViewsLabel(early)}
    </span>
  )
}

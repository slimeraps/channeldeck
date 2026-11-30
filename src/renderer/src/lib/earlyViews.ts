import { type EarlyViews, milestoneLabel } from '@shared/schemas/earlyViews'

const whole = new Intl.NumberFormat('en-US')

function times(ratio: number): string {
  return ratio >= 10 ? `${Math.round(ratio)}×` : `${ratio.toFixed(1)}×`
}

/** The tooltip: the numbers behind the badge, in a sentence. */
export function earlyViewsTitle(early: EarlyViews, isShort: boolean): string {
  const at = milestoneLabel(early.milestoneHours)
  const one = isShort ? 'Short' : 'video'
  const base = `${whole.format(early.views)} views ${at} after going public.`
  if (early.typicalViews === null) {
    return (
      `${base} ChannelDeck needs a few more of your ${isShort ? 'Shorts' : 'videos'} at ${at} ` +
      `before it can say what's typical (has ${early.peers}).`
    )
  }
  return (
    `${base} Your typical ${one} had ${whole.format(Math.round(early.typicalViews))} by then ` +
    `(middle of your last ${early.peers}).`
  )
}

/** "Taking off 2.4× at 24h", "Slow start 0.2× at 3h", "Typical at 24h", or "312 views at 1h". */
export function earlyViewsLabel(early: EarlyViews): string {
  const at = milestoneLabel(early.milestoneHours)
  const ratio = early.ratio ?? 0
  switch (early.verdict) {
    case 'taking_off':
      return `Taking off ${times(ratio)} at ${at}`
    case 'slow':
      return `Slow start ${times(ratio)} at ${at}`
    case 'typical':
      return `Typical at ${at}`
    case 'learning':
      return `${whole.format(early.views)} views at ${at}`
  }
}

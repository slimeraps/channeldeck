import { DateTime } from 'luxon'
import type {
  InsightFinding,
  InsightFormat,
  InsightsReport,
  InsightVideo,
  InsightWindow
} from '@shared/schemas/insights'

/**
 * Video insights, pure: which videos count, how they rank, and what the best and worst groups
 * share or do differently. Only measurable traits (posting time, length, title shape, game,
 * layout, how viewers behaved); the "Copy for Claude" prompt hands the rest to Claude.
 *
 * Ranking: views per day since publishing, within one channel and one format, so a new video
 * isn't punished for being new and an old one doesn't win just by being old.
 * Differences: Fisher's exact test (yes/no traits) and Mann–Whitney U (numbers), two-sided.
 */

/** Too new to judge. */
export const MIN_AGE_DAYS = 3
export const MIN_VIDEOS = 12
export const MIN_GROUP = 4
export const MAX_GROUP = 50
/** A trait shared by at least this share of a group counts as "in common". */
export const COMMON_SHARE = 0.6
const STRONG_P = 0.05
const POSSIBLE_P = 0.2
const MAX_COMMON = 8
const MAX_DIFFERENCES = 10

/** One upload before ranking. */
export type InsightCandidate = Omit<InsightVideo, 'viewsPerDay'> & { isShort: boolean }

export interface AnalyzeArgs {
  videos: readonly InsightCandidate[]
  format: InsightFormat
  window: InsightWindow
  now: Date
  /** IANA zone used for posting day and time. */
  zone: string
  channelTitle: string
  scannedVideos: number
}

export type InsightsAnalysis = Omit<InsightsReport, 'accountId' | 'fetchedAt'>

// ---------------------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------------------

const logFactorials: number[] = [0]
function logFactorial(n: number): number {
  for (let i = logFactorials.length; i <= n; i++) {
    logFactorials[i] = (logFactorials[i - 1] as number) + Math.log(i)
  }
  return logFactorials[n] as number
}

/**
 * Two-sided Fisher's exact test: `a` of `n1` in one group and `b` of `n2` in the other have
 * the trait. Returns the p-value (1 = no evidence of a difference).
 */
export function fisherExact(a: number, n1: number, b: number, n2: number): number {
  const k = a + b
  const n = n1 + n2
  const logP = (x: number) =>
    logFactorial(k) +
    logFactorial(n - k) +
    logFactorial(n1) +
    logFactorial(n2) -
    logFactorial(x) -
    logFactorial(k - x) -
    logFactorial(n1 - x) -
    logFactorial(n2 - k + x) -
    logFactorial(n)
  const observed = logP(a)
  let p = 0
  for (let x = Math.max(0, k - n2); x <= Math.min(k, n1); x++) {
    const lp = logP(x)
    if (lp <= observed + 1e-7) p += Math.exp(lp)
  }
  return Math.min(1, p)
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, error < 1.5e-7). */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(z) / Math.SQRT2))
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))))
  const erf = 1 - poly * Math.exp(-(z * z) / 2)
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2
}

/** Two-sided Mann–Whitney U test (normal approximation, continuity-corrected). */
export function mannWhitney(xs: readonly number[], ys: readonly number[]): number {
  const n1 = xs.length
  const n2 = ys.length
  if (n1 === 0 || n2 === 0) return 1
  const all = [...xs.map((v) => ({ v, g: 0 })), ...ys.map((v) => ({ v, g: 1 }))].sort(
    (p, q) => p.v - q.v
  )
  let rankSum = 0
  for (let i = 0; i < all.length;) {
    let j = i
    while (j + 1 < all.length && all[j + 1]?.v === all[i]?.v) j++
    const rank = (i + j) / 2 + 1
    for (let k = i; k <= j; k++) if (all[k]?.g === 0) rankSum += rank
    i = j + 1
  }
  const u = rankSum - (n1 * (n1 + 1)) / 2
  const mu = (n1 * n2) / 2
  const sigma = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12)
  if (sigma === 0) return 1
  const z = Math.max(0, Math.abs(u - mu) - 0.5) / sigma
  return Math.min(1, 2 * (1 - normalCdf(z)))
}

export function median(values: readonly number[]): number {
  return quantile(values, 0.5)
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const a = sorted[lo] as number
  const b = sorted[hi] as number
  return a + (b - a) * (pos - lo)
}

// ---------------------------------------------------------------------------------------
// Traits
// ---------------------------------------------------------------------------------------

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const LAYOUT_NAMES: Record<string, string> = {
  blur_fill: 'Blurred fill',
  center_crop: 'Center crop',
  facecam_split: 'Facecam split'
}
const EMOJI = /\p{Extended_Pictographic}/u

interface CategoryTrait {
  kind: 'category'
  key: string
  /** The value for a video, or null when it doesn't apply / isn't known. */
  value: (v: InsightVideo, zone: string) => string | null
  /** "posted on a Saturday": completes "N of M are …" and "Best videos are more often …". */
  phrase: (value: string) => string
  /** Only "yes" / "no" values. */
  yesNo?: true
}

interface NumberTrait {
  kind: 'number'
  key: string
  label: string
  value: (v: InsightVideo) => number | null
  format: (n: number) => string
  /** Words for "best videos …" when their median is higher / lower. */
  higher: string
  lower: string
  /** Describe the group's typical range under "in common". */
  describeRange: boolean
}

type Trait = CategoryTrait | NumberTrait

function localTime(v: InsightVideo, zone: string): DateTime {
  return DateTime.fromISO(v.publishedAt, { zone: 'utc' }).setZone(zone)
}

function timeOfDay(hour: number): string {
  if (hour < 6) return 'late night (12–6 am)'
  if (hour < 12) return 'the morning (6 am–12 pm)'
  if (hour < 18) return 'the afternoon (12–6 pm)'
  return 'the evening (6 pm–12 am)'
}

const yesNo = (b: boolean | null) => (b === null ? null : b ? 'yes' : 'no')

function boolTrait(
  key: string,
  test: (v: InsightVideo) => boolean | null,
  yes: string,
  no: string
): CategoryTrait {
  return {
    kind: 'category',
    key,
    yesNo: true,
    value: (v) => yesNo(test(v)),
    phrase: (value) => (value === 'yes' ? yes : no)
  }
}

function per1k(n: number | null, views: number): number | null {
  return n === null || views <= 0 ? null : (n / views) * 1000
}

export function formatSeconds(seconds: number): string {
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rest = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`
}

const oneDecimal = (n: number) =>
  n >= 10 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1)

export const TRAITS: readonly Trait[] = [
  {
    kind: 'category',
    key: 'weekday',
    value: (v, zone) => WEEKDAYS[localTime(v, zone).weekday - 1] ?? null,
    phrase: (day) => `posted on a ${day}`
  },
  {
    kind: 'category',
    key: 'timeOfDay',
    value: (v, zone) => timeOfDay(localTime(v, zone).hour),
    phrase: (slot) => `posted in ${slot}`
  },
  boolTrait(
    'titleNumber',
    (v) => /\d/.test(v.title),
    'titled with a number in it',
    'titled without any number'
  ),
  boolTrait(
    'titleEmoji',
    (v) => EMOJI.test(v.title),
    'titled with an emoji',
    'titled without emoji'
  ),
  boolTrait(
    'titleQuestion',
    (v) => v.title.includes('?'),
    'titled as a question',
    'titled without a question mark'
  ),
  boolTrait(
    'titleCaps',
    (v) => /\b[A-Z]{3,}\b/.test(v.title),
    'titled with an ALL-CAPS word',
    'titled without ALL-CAPS words'
  ),
  boolTrait(
    'titleHashtag',
    (v) => /(^|\s)#\w/.test(v.title),
    'titled with a hashtag',
    'titled without hashtags'
  ),
  {
    kind: 'category',
    key: 'source',
    value: (v) => v.source,
    phrase: (s) =>
      s === 'autopost'
        ? 'autoposts'
        : s === 'channeldeck'
          ? 'posted from the ChannelDeck editor'
          : 'uploaded outside ChannelDeck'
  },
  {
    kind: 'category',
    key: 'game',
    value: (v) => v.game,
    phrase: (game) => `${game} clips`
  },
  {
    kind: 'category',
    key: 'layout',
    value: (v) => v.layout,
    phrase: (kind) => `in the ${LAYOUT_NAMES[kind] ?? kind} layout`
  },
  boolTrait('captions', (v) => v.captions, 'captioned', 'without captions'),
  boolTrait('series', (v) => v.inSeries, 'part of a numbered series', 'not part of a series'),
  {
    kind: 'number',
    key: 'duration',
    label: 'length',
    value: (v) => (v.durationSec > 0 ? v.durationSec : null),
    format: formatSeconds,
    higher: 'are longer',
    lower: 'are shorter',
    describeRange: true
  },
  {
    kind: 'number',
    key: 'titleLength',
    label: 'title length',
    value: (v) => [...v.title].length,
    format: (n) => `${Math.round(n)} characters`,
    higher: 'have longer titles',
    lower: 'have shorter titles',
    describeRange: true
  },
  {
    kind: 'number',
    key: 'tags',
    label: 'tags',
    value: (v) => v.tagCount,
    format: (n) => `${Math.round(n)} tags`,
    higher: 'use more tags',
    lower: 'use fewer tags',
    describeRange: false
  },
  {
    kind: 'number',
    key: 'viewed',
    label: 'average % viewed',
    value: (v) => v.averageViewPercentage,
    format: (n) => `${Math.round(n)}% viewed`,
    higher: 'keep viewers watching longer',
    lower: 'lose viewers sooner',
    describeRange: false
  },
  {
    kind: 'number',
    key: 'likes',
    label: 'likes per 1,000 views',
    value: (v) => per1k(v.likes, v.views),
    format: (n) => `${oneDecimal(n)} likes per 1k views`,
    higher: 'get more likes per view',
    lower: 'get fewer likes per view',
    describeRange: false
  },
  {
    kind: 'number',
    key: 'comments',
    label: 'comments per 1,000 views',
    value: (v) => per1k(v.comments, v.views),
    format: (n) => `${oneDecimal(n)} comments per 1k views`,
    higher: 'get more comments per view',
    lower: 'get fewer comments per view',
    describeRange: false
  },
  {
    kind: 'number',
    key: 'shares',
    label: 'shares per 1,000 views',
    value: (v) => per1k(v.shares, v.views),
    format: (n) => `${oneDecimal(n)} shares per 1k views`,
    higher: 'get shared more per view',
    lower: 'get shared less per view',
    describeRange: false
  },
  {
    kind: 'number',
    key: 'subscribers',
    label: 'subscribers per 1,000 views',
    value: (v) => per1k(v.subscribersGained, v.views),
    format: (n) => `${oneDecimal(n)} new subscribers per 1k views`,
    higher: 'win more subscribers per view',
    lower: 'win fewer subscribers per view',
    describeRange: false
  }
]

// ---------------------------------------------------------------------------------------
// Ranking and groups
// ---------------------------------------------------------------------------------------

export function ageDays(publishedAt: string, now: Date): number {
  return (now.getTime() - Date.parse(publishedAt)) / 86_400_000
}

/** Videos that fit the format and window and are old enough, ranked best first. */
export function rankVideos(
  videos: readonly InsightCandidate[],
  format: InsightFormat,
  window: InsightWindow,
  now: Date
): InsightVideo[] {
  const maxAge = window === 'all' ? Infinity : Number(window)
  return videos
    .filter((v) => v.isShort === (format === 'shorts'))
    .filter((v) => {
      const age = ageDays(v.publishedAt, now)
      return age >= MIN_AGE_DAYS && age <= maxAge
    })
    .map(({ isShort: _isShort, ...v }) => ({
      ...v,
      viewsPerDay: v.views / Math.max(1, ageDays(v.publishedAt, now))
    }))
    .sort((a, b) => b.viewsPerDay - a.viewsPerDay || b.views - a.views)
}

/** Top and bottom fifth, at least MIN_GROUP and at most MAX_GROUP each; 0 = not enough. */
export function groupSizeFor(count: number): number {
  if (count < MIN_VIDEOS) return 0
  return Math.min(MAX_GROUP, Math.max(MIN_GROUP, Math.round(count * 0.2)))
}

// ---------------------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------------------

function strengthOf(p: number): 'strong' | 'possible' | null {
  if (p < STRONG_P) return 'strong'
  if (p < POSSIBLE_P) return 'possible'
  return null
}

interface Scored {
  finding: InsightFinding
  /** Sort key: share for "in common", p-value for differences. */
  score: number
}

function categoryValues(trait: CategoryTrait, group: readonly InsightVideo[], zone: string) {
  const byValue = new Map<string, string[]>()
  for (const v of group) {
    const value = trait.value(v, zone)
    if (value === null) continue
    byValue.set(value, [...(byValue.get(value) ?? []), v.videoId])
  }
  return byValue
}

function commonFindings(
  kind: 'common_best' | 'common_worst',
  group: readonly InsightVideo[],
  other: readonly InsightVideo[],
  zone: string
): InsightFinding[] {
  const n = group.length
  const scored: Scored[] = []
  const otherName = kind === 'common_best' ? 'Worst' : 'Best'
  for (const trait of TRAITS) {
    if (trait.kind === 'category') {
      const mine = categoryValues(trait, group, zone)
      const theirs = categoryValues(trait, other, zone)
      for (const [value, ids] of mine) {
        // Lacking something (no emoji, no question mark) isn't much of a shared trait.
        if (trait.yesNo && value === 'no') continue
        if (ids.length < 3 || ids.length / n < COMMON_SHARE) continue
        const otherCount = theirs.get(value)?.length ?? 0
        const share = ids.length / n
        scored.push({
          // What sets the group apart comes before what both groups share.
          score: share + (share - otherCount / Math.max(1, other.length)) / 2,
          finding: {
            kind,
            text: `${ids.length} of ${n} are ${trait.phrase(value)}.`,
            detail: `${otherName} videos: ${otherCount} of ${other.length}.`,
            strength: 'common',
            videoIds: ids
          }
        })
      }
    } else if (trait.describeRange) {
      const values = group.map(trait.value).filter((x): x is number => x !== null)
      if (values.length < 3) continue
      const lo = trait.format(quantile(values, 0.25))
      const hi = trait.format(quantile(values, 0.75))
      const otherValues = other.map(trait.value).filter((x): x is number => x !== null)
      scored.push({
        score: 0.5,
        finding: {
          kind,
          text:
            lo === hi
              ? `Typical ${trait.label}: ${lo}.`
              : `Typical ${trait.label}: ${lo} to ${hi} (the middle half).`,
          detail: `Median ${trait.format(median(values))}; ${otherName.toLowerCase()} videos ${trait.format(median(otherValues))}.`,
          strength: 'common',
          videoIds: []
        }
      })
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_COMMON)
    .map((s) => s.finding)
}

function differenceFindings(
  best: readonly InsightVideo[],
  worst: readonly InsightVideo[],
  zone: string
): InsightFinding[] {
  const scored: Scored[] = []
  for (const trait of TRAITS) {
    if (trait.kind === 'category') {
      const b = categoryValues(trait, best, zone)
      const w = categoryValues(trait, worst, zone)
      for (const value of new Set([...b.keys(), ...w.keys()])) {
        const bIds = b.get(value) ?? []
        const wIds = w.get(value) ?? []
        const bShare = bIds.length / best.length
        const wShare = wIds.length / worst.length
        // A yes/no trait's "no" is its "yes" mirrored, so only the side the best lean to counts.
        const bestLeans = bShare > wShare
        if (!bestLeans && trait.yesNo) continue
        const p = fisherExact(bIds.length, best.length, wIds.length, worst.length)
        const strength = strengthOf(p)
        if (!strength || Math.abs(bShare - wShare) < 0.25) continue
        scored.push({
          score: p,
          finding: {
            kind: 'difference',
            text: `${bestLeans ? 'Best' : 'Worst'} videos are more often ${trait.phrase(value)}.`,
            detail: `Best: ${bIds.length} of ${best.length}. Worst: ${wIds.length} of ${worst.length}.`,
            strength,
            videoIds: [...bIds, ...wIds]
          }
        })
      }
    } else {
      const bv = best.map(trait.value).filter((x): x is number => x !== null)
      const wv = worst.map(trait.value).filter((x): x is number => x !== null)
      if (bv.length < MIN_GROUP || wv.length < MIN_GROUP) continue
      const bm = median(bv)
      const wm = median(wv)
      if (bm === wm) continue
      const p = mannWhitney(bv, wv)
      const strength = strengthOf(p)
      if (!strength) continue
      scored.push({
        score: p,
        finding: {
          kind: 'difference',
          text: `Best videos ${bm > wm ? trait.higher : trait.lower}.`,
          detail: `Median: best ${trait.format(bm)}, worst ${trait.format(wm)}.`,
          strength,
          videoIds: []
        }
      })
    }
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_DIFFERENCES)
    .map((s) => s.finding)
}

// ---------------------------------------------------------------------------------------
// Everything together
// ---------------------------------------------------------------------------------------

export function analyzeVideos(args: AnalyzeArgs): InsightsAnalysis {
  const ranked = rankVideos(args.videos, args.format, args.window, args.now)
  const size = groupSizeFor(ranked.length)
  const base = {
    format: args.format,
    window: args.window,
    scannedVideos: args.scannedVideos,
    comparedVideos: ranked.length
  }
  if (size === 0) {
    const what = args.format === 'shorts' ? 'Shorts' : 'long-form videos'
    return {
      ...base,
      groupSize: 0,
      notEnough:
        `Insights need at least ${MIN_VIDEOS} public ${what} that are ${MIN_AGE_DAYS}+ days old` +
        `${args.window === 'all' ? '' : ` and from the last ${args.window} days`}. ` +
        `This channel has ${ranked.length}.`,
      best: [],
      worst: [],
      commonBest: [],
      commonWorst: [],
      differences: [],
      prompt: ''
    }
  }
  const best = ranked.slice(0, size)
  const worst = ranked.slice(-size).reverse()
  const commonBest = commonFindings('common_best', best, worst, args.zone)
  const commonWorst = commonFindings('common_worst', worst, best, args.zone)
  const differences = differenceFindings(best, worst, args.zone)
  const analysis: InsightsAnalysis = {
    ...base,
    groupSize: size,
    notEnough: null,
    best,
    worst,
    commonBest,
    commonWorst,
    differences,
    prompt: ''
  }
  return { ...analysis, prompt: claudePrompt(analysis, args.channelTitle, args.zone) }
}

// ---------------------------------------------------------------------------------------
// Copy for Claude
// ---------------------------------------------------------------------------------------

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

function videoTable(videos: readonly InsightVideo[], zone: string): string {
  const rows = videos.map((v, i) => {
    const when = localTime(v, zone).toFormat('ccc LLL d yyyy, h:mm a')
    const pct = v.averageViewPercentage === null ? '–' : `${Math.round(v.averageViewPercentage)}%`
    const likes = per1k(v.likes, v.views)
    const shares = per1k(v.shares, v.views)
    return (
      `| ${i + 1} | ${cell(v.title)} | ${when} | ${formatSeconds(v.durationSec)} | ` +
      `${Math.round(v.views)} | ${oneDecimal(v.viewsPerDay)} | ${pct} | ` +
      `${likes === null ? '–' : oneDecimal(likes)} | ${shares === null ? '–' : oneDecimal(shares)} | ` +
      `${cell(v.game ?? '–')} | ${v.layout ? (LAYOUT_NAMES[v.layout] ?? v.layout) : '–'} | ` +
      `https://youtu.be/${v.videoId} |`
    )
  })
  return [
    '| # | Title | Published | Length | Views | Views/day | % viewed | Likes/1k | Shares/1k | Game | Layout | Link |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows
  ].join('\n')
}

function findingLines(findings: readonly InsightFinding[]): string {
  if (findings.length === 0) return '- (nothing stood out)'
  return findings.map((f) => `- ${f.text} ${f.detail}`).join('\n')
}

/** The markdown "Copy for Claude" puts on the clipboard. */
export function claudePrompt(
  analysis: InsightsAnalysis,
  channelTitle: string,
  zone: string
): string {
  const what = analysis.format === 'shorts' ? 'Shorts' : 'long-form videos'
  const window = analysis.window === 'all' ? 'all time' : `the last ${analysis.window} days`
  const n = analysis.groupSize
  return [
    `I run the YouTube channel "${cell(channelTitle)}". Below are my best and worst ${what}, ` +
      `ranked by views per day since publishing (${analysis.comparedVideos} public ${what} from ${window}, ` +
      `each at least ${MIN_AGE_DAYS} days old; times are ${zone}).`,
    '',
    'Please tell me:',
    '1. What my best videos have in common with each other.',
    '2. What my worst videos have in common with each other.',
    '3. What my best videos do differently from my worst ones, if anything clearly stands out.',
    '',
    'Look at the titles (wording, hooks, length, style), the topics and games, video length, ' +
      'posting day and time, and how viewers behaved (% viewed, likes and shares per 1,000 views). ' +
      'Point to specific videos as evidence. If a pattern rests on only a few videos, or the two ' +
      'groups look too alike to tell apart, say so instead of guessing. Finish with 3 to 5 concrete ' +
      'things I could try next.',
    '',
    `## Best ${n} (highest views per day)`,
    videoTable(analysis.best, zone),
    '',
    `## Worst ${n} (lowest views per day)`,
    videoTable(analysis.worst, zone),
    '',
    '## Simple counts ChannelDeck already worked out (check them, don’t just repeat them)',
    '',
    'Best videos have in common:',
    findingLines(analysis.commonBest),
    '',
    'Worst videos have in common:',
    findingLines(analysis.commonWorst),
    '',
    'Differences between the groups:',
    findingLines(analysis.differences),
    ''
  ].join('\n')
}

import { DateTime } from 'luxon'
import {
  HEATMAP_BLOCK_HOURS,
  HEATMAP_BLOCK_LABELS,
  HEATMAP_MIN_COUNT,
  type HeatCell,
  type InsightBreakdown,
  type InsightHeatmap,
  type InsightFinding,
  type InsightFormat,
  type InsightRetention,
  type InsightsReport,
  type InsightVideo,
  type InsightWindow,
  BARELY_SHOWN_VIEWS,
  TRAFFIC_GROUPS,
  TRAFFIC_LABELS,
  type TrafficGroup
} from '@shared/schemas/insights'

/**
 * Video insights, pure: which videos count, how they rank, and what the best and worst groups
 * share or do differently. Only measurable traits (posting time, length, title shape, game,
 * layout, how viewers behaved); the "Copy for Claude" prompt hands the rest to Claude.
 *
 * Ranking: views compared with a typical video of the same age, within one channel and one
 * format. Most views come in the first days, so plain views per day would rank every new video
 * above every old one; total views would do the opposite. A curve fitted to the channel's own
 * videos (log views against log age) says what's typical at each age.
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
const MAX_DIFFERENCES = 15

/** One upload before ranking. */
export type InsightCandidate = Omit<InsightVideo, 'viewsPerDay' | 'score'> & { isShort: boolean }

export interface AnalyzeArgs {
  videos: readonly InsightCandidate[]
  format: InsightFormat
  window: InsightWindow
  now: Date
  /** IANA zone used for posting day and time. */
  zone: string
  channelTitle: string
  scannedVideos: number
  /** Things the service couldn't read, passed through to the report. */
  notes?: string[]
  /** Enabled autopost rules for this channel and format (slot times in `zone`). */
  rules?: readonly RuleSlots[]
}

/** An autopost rule's posting times: "HH:mm" slots on ISO weekdays (1 = Monday). */
export interface RuleSlots {
  name: string
  slots: readonly string[]
  weekdays: readonly number[]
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
  /** Shorter format for the "Median: best …, worst …" line, when the sentence says what it is. */
  short?: (n: number) => string
  /** Words for "best videos …" when their median is higher / lower. */
  higher: string
  lower: string
  /** Describe the group's typical range under "in common". */
  describeRange: boolean
}

type Trait = CategoryTrait | NumberTrait

/** Traits that describe how viewers and YouTube responded rather than something you decide. */
const RESULT_TRAITS = new Set([
  'viewed',
  'likes',
  'comments',
  'shares',
  'subscribers',
  'hook',
  'half',
  'end',
  'stayed'
])

export function aboutOf(key: string): 'choice' | 'result' {
  return RESULT_TRAITS.has(key) || key.startsWith('traffic_') ? 'result' : 'choice'
}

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

/** Seconds the hook is judged at: the first moments of a Short, the intro of a video. */
export function hookSeconds(format: InsightFormat): number {
  return format === 'shorts' ? 3 : 30
}

function percentTrait(
  key: string,
  label: string,
  value: (v: InsightVideo) => number | null,
  higher: string,
  lower: string,
  unit: string
): NumberTrait {
  return {
    kind: 'number',
    key,
    label,
    value,
    format: (n) => `${Math.round(n)}% ${unit}`,
    short: (n) => `${Math.round(n)}%`,
    higher,
    lower,
    describeRange: false
  }
}

/** Every trait for one format: the base ones plus retention, traffic and clip traits. */
export function traitsFor(format: InsightFormat): Trait[] {
  const hook = hookSeconds(format)
  const traits: Trait[] = [
    ...TRAITS,
    percentTrait(
      'hook',
      `viewers still watching at ${hook}s`,
      (v) => v.retention?.atHook ?? null,
      `hold more viewers through the first ${hook} seconds`,
      `lose more viewers in the first ${hook} seconds`,
      `still watching at ${hook}s`
    ),
    percentTrait(
      'half',
      'viewers still watching halfway',
      (v) => v.retention?.atHalf ?? null,
      'keep more viewers to the halfway point',
      'keep fewer viewers to the halfway point',
      'still watching halfway'
    ),
    percentTrait(
      'end',
      'viewers still watching at the end',
      (v) => v.retention?.atEnd ?? null,
      'keep more viewers to the end',
      'keep fewer viewers to the end',
      'still watching at the end'
    ),
    ...TRAFFIC_GROUPS.filter((g) => g !== 'other').map((g) =>
      percentTrait(
        `traffic_${g}`,
        `views from ${TRAFFIC_LABELS[g]}`,
        (v) => (v.traffic ? (v.traffic[g] ?? 0) : null),
        `get more of their views from ${TRAFFIC_LABELS[g]}`,
        `get less of their views from ${TRAFFIC_LABELS[g]}`,
        `of views from ${TRAFFIC_LABELS[g]}`
      )
    ),
    {
      kind: 'number',
      key: 'clipViews',
      label: 'Twitch clip views',
      value: (v) => v.clipViews,
      format: (n) => `${Math.round(n)} Twitch views`,
      higher: 'come from clips with more Twitch views',
      lower: 'come from clips with fewer Twitch views',
      describeRange: false
    },
    {
      kind: 'number',
      key: 'clipAge',
      label: 'days from clip to post',
      value: (v) => v.clipAgeDays,
      format: (n) => `${oneDecimal(n)} days after the clip`,
      higher: 'were posted longer after the clip was made',
      lower: 'were posted sooner after the clip was made',
      describeRange: true
    },
    {
      kind: 'category',
      key: 'clipper',
      value: (v) => v.clipper,
      phrase: (name) => `clipped by ${name}`
    }
  ]
  if (format === 'shorts') {
    traits.push(
      percentTrait(
        'stayed',
        'plays that stayed (engaged views ÷ views)',
        (v) =>
          v.engagedViews === null || v.views <= 0
            ? null
            : Math.min(100, (v.engagedViews / v.views) * 100),
        'get swiped away less (more engaged views per play)',
        'get swiped away more (fewer engaged views per play)',
        'of plays stayed'
      )
    )
  }
  return traits
}

// ---------------------------------------------------------------------------------------
// Retention and traffic
// ---------------------------------------------------------------------------------------

/**
 * Sums up a retention curve (YouTube's 100 points of audienceWatchRatio, 0.01–1.0 of the
 * video). Values are % of viewers who started; rewatches can push a point above 100.
 */
export function retentionSummary(
  points: readonly { ratio: number; watch: number }[],
  durationSec: number,
  hookSec: number
): InsightRetention | null {
  const curve = [...points].filter((p) => p.ratio > 0).sort((a, b) => a.ratio - b.ratio)
  if (curve.length < 2 || durationSec <= 0) return null
  const at = (ratio: number) => {
    const point = curve.find((p) => p.ratio >= ratio - 1e-9) ?? curve[curve.length - 1]
    return (point?.watch ?? 0) * 100
  }
  let biggestDrop = 0
  let biggestDropRatio = curve[0]?.ratio ?? 0
  for (let i = 1; i < curve.length; i++) {
    const prev = curve[i - 1] as { ratio: number; watch: number }
    const cur = curve[i] as { ratio: number; watch: number }
    if (prev.watch - cur.watch > biggestDrop) {
      biggestDrop = prev.watch - cur.watch
      biggestDropRatio = prev.ratio
    }
  }
  const hookRatio = Math.min(1, Math.max(0.01, Math.ceil((hookSec / durationSec) * 100) / 100))
  return {
    hookSec,
    atHook: at(hookRatio),
    atHalf: at(0.5),
    atEnd: at(1),
    biggestDropSec: Math.round(biggestDropRatio * durationSec)
  }
}

/**
 * YouTube enum values compared without caring about spelling style: the docs write
 * "VIDEO_ON_DEMAND" and "YT_SEARCH", but responses may say "videoOnDemand" or "ytSearch".
 */
export function enumKey(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toUpperCase()
}

const TRAFFIC_GROUP_OF: Record<string, TrafficGroup> = {
  SHORTS: 'shorts_feed',
  SUBSCRIBER: 'browse',
  NOTIFICATION: 'browse',
  RELATED_VIDEO: 'suggested',
  END_SCREEN: 'suggested',
  YT_SEARCH: 'search',
  HASHTAGS: 'search',
  YT_CHANNEL: 'channel',
  EXT_URL: 'external',
  NO_LINK_EMBEDDED: 'external',
  NO_LINK_OTHER: 'external'
}

const TRAFFIC_GROUP_BY_KEY = new Map(
  Object.entries(TRAFFIC_GROUP_OF).map(([source, group]) => [enumKey(source), group])
)

/** Views by insightTrafficSourceType → % per traffic group, or null with no views. */
export function trafficShares(
  rows: readonly { source: string; views: number }[]
): Record<TrafficGroup, number> | null {
  const total = rows.reduce((sum, r) => sum + Math.max(0, r.views), 0)
  if (total <= 0) return null
  const shares = Object.fromEntries(TRAFFIC_GROUPS.map((g) => [g, 0])) as Record<
    TrafficGroup,
    number
  >
  for (const r of rows) {
    const group = TRAFFIC_GROUP_BY_KEY.get(enumKey(r.source)) ?? 'other'
    shares[group] += (Math.max(0, r.views) / total) * 100
  }
  return shares
}

/** The traffic group with the most views, e.g. "the Shorts feed 82%". */
export function topTraffic(traffic: Record<TrafficGroup, number> | null): string | null {
  if (!traffic) return null
  const [group, share] = Object.entries(traffic).sort((a, b) => b[1] - a[1])[0] ?? []
  return group && share ? `${TRAFFIC_LABELS[group as TrafficGroup]} ${Math.round(share)}%` : null
}

// ---------------------------------------------------------------------------------------
// Breakdowns over every compared video
// ---------------------------------------------------------------------------------------

interface Bucket {
  label: string
  test: (v: InsightVideo, zone: string) => boolean
}

function lengthBuckets(format: InsightFormat): Bucket[] {
  const range = (lo: number, hi: number, label: string): Bucket => ({
    label,
    test: (v) => v.durationSec >= lo && v.durationSec < hi
  })
  return format === 'shorts'
    ? [
        range(0, 15, 'Under 15s'),
        range(15, 30, '15–30s'),
        range(30, 45, '30–45s'),
        range(45, 61, '45–60s'),
        range(61, Infinity, 'Over 1 min')
      ]
    : [
        range(0, 480, 'Under 8 min'),
        range(480, 900, '8–15 min'),
        range(900, 1800, '15–30 min'),
        range(1800, Infinity, '30 min or more')
      ]
}

const TITLE_BUCKETS: Bucket[] = [
  { label: 'Under 30 characters', test: (v) => [...v.title].length < 30 },
  {
    label: '30–50 characters',
    test: (v) => [...v.title].length >= 30 && [...v.title].length < 50
  },
  {
    label: '50–70 characters',
    test: (v) => [...v.title].length >= 50 && [...v.title].length < 70
  },
  { label: '70 or more characters', test: (v) => [...v.title].length >= 70 }
]

const TIME_SLOTS = [
  'late night (12–6 am)',
  'the morning (6 am–12 pm)',
  'the afternoon (12–6 pm)',
  'the evening (6 pm–12 am)'
]

const SOURCE_LABELS: Record<string, string> = {
  autopost: 'Autoposts',
  channeldeck: 'ChannelDeck editor',
  outside: 'Uploaded elsewhere'
}

function breakdown(
  key: string,
  title: string,
  videos: readonly InsightVideo[],
  buckets: readonly Bucket[],
  zone: string
): InsightBreakdown | null {
  const rows = buckets
    .map((b) => {
      const inBucket = videos.filter((v) => b.test(v, zone))
      return {
        label: b.label,
        count: inBucket.length,
        medianViewsPerDay: median(inBucket.map((v) => v.viewsPerDay)),
        // Scores are already relative to the channel's typical video of the same age.
        relative: median(inBucket.map((v) => v.score))
      }
    })
    .filter((r) => r.count > 0)
  return rows.length >= 2 ? { key, title, rows } : null
}

function valueBuckets(
  videos: readonly InsightVideo[],
  value: (v: InsightVideo) => string | null,
  label: (value: string) => string = (x) => x,
  max = 8
): Bucket[] {
  const counts = new Map<string, number>()
  for (const v of videos) {
    const x = value(v)
    if (x !== null) counts.set(x, (counts.get(x) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([x]) => ({ label: label(x), test: (v) => value(v) === x }))
}

/** Median score by posting day, time, length, title length, game and source. */
export function breakdowns(
  videos: readonly InsightVideo[],
  format: InsightFormat,
  zone: string
): InsightBreakdown[] {
  const capitalize = (x: string) => x.charAt(0).toUpperCase() + x.slice(1)
  return [
    breakdown(
      'weekday',
      'By posting day',
      videos,
      WEEKDAYS.map((day) => ({
        label: day,
        test: (v, z) => WEEKDAYS[localTime(v, z).weekday - 1] === day
      })),
      zone
    ),
    breakdown(
      'time',
      'By posting time',
      videos,
      TIME_SLOTS.map((slot) => ({
        label: capitalize(slot.replace(/^the /, '')),
        test: (v, z) => timeOfDay(localTime(v, z).hour) === slot
      })),
      zone
    ),
    breakdown('length', 'By length', videos, lengthBuckets(format), zone),
    breakdown('title', 'By title length', videos, TITLE_BUCKETS, zone),
    breakdown(
      'game',
      'By game',
      videos,
      valueBuckets(videos, (v) => v.game),
      zone
    ),
    breakdown(
      'source',
      'By how it was posted',
      videos,
      valueBuckets(
        videos,
        (v) => v.source,
        (x) => SOURCE_LABELS[x] ?? x
      ),
      zone
    )
  ].filter((b): b is InsightBreakdown => b !== null)
}

// ---------------------------------------------------------------------------------------
// Ranking and groups
// ---------------------------------------------------------------------------------------

export function ageDays(publishedAt: string, now: Date): number {
  return (now.getTime() - Date.parse(publishedAt)) / 86_400_000
}

/**
 * How views typically grow with age on this channel: a least-squares line through
 * (log age, log views), slope kept between 0 (views stop growing after the first days, like most
 * Shorts) and 1 (views keep coming at a steady rate).
 */
export function ageCurve(points: readonly { ageDays: number; views: number }[]): {
  intercept: number
  slope: number
} {
  const xs = points.map((p) => Math.log(Math.max(1, p.ageDays)))
  const ys = points.map((p) => Math.log(Math.max(0, p.views) + 1))
  const n = points.length
  if (n === 0) return { intercept: 0, slope: 0 }
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxx = 0
  let sxy = 0
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] as number) - mx
    sxx += dx * dx
    sxy += dx * ((ys[i] as number) - my)
  }
  const slope = sxx > 1e-9 ? Math.min(1, Math.max(0, sxy / sxx)) : 0
  return { intercept: my - slope * mx, slope }
}

/** Videos that fit the format and window and are old enough, ranked best first. */
export function rankVideos(
  videos: readonly InsightCandidate[],
  format: InsightFormat,
  window: InsightWindow,
  now: Date
): InsightVideo[] {
  const maxAge = window === 'all' ? Infinity : Number(window)
  const kept = videos
    .filter((v) => v.isShort === (format === 'shorts'))
    .filter((v) => {
      const age = ageDays(v.publishedAt, now)
      return age >= MIN_AGE_DAYS && age <= maxAge
    })
  const curve = ageCurve(
    kept.map((v) => ({ ageDays: ageDays(v.publishedAt, now), views: v.views }))
  )
  const scored = kept.map(({ isShort: _isShort, ...v }) => {
    const age = Math.max(1, ageDays(v.publishedAt, now))
    const expected = curve.intercept + curve.slope * Math.log(age)
    return {
      ...v,
      viewsPerDay: v.views / age,
      score: Math.exp(Math.log(Math.max(0, v.views) + 1) - expected)
    }
  })
  // 1.0 = the channel's median video, so "2×" reads as "twice as many views as typical".
  const typical = median(scored.map((v) => v.score)) || 1
  return scored
    .map((v) => ({ ...v, score: v.score / typical }))
    .sort((a, b) => b.score - a.score || b.views - a.views)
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

/** "37 to 87 characters" rather than "37 characters to 87 characters". */
export function fromTo(lo: string, hi: string): string {
  const a = /^(\d+(?:\.\d+)?)([^\d:].*)$/.exec(lo)
  const b = /^(\d+(?:\.\d+)?)([^\d:].*)$/.exec(hi)
  return a && b && a[2] === b[2] ? `${a[1]} to ${hi}` : `${lo} to ${hi}`
}

function commonFindings(
  kind: 'common_best' | 'common_worst',
  group: readonly InsightVideo[],
  other: readonly InsightVideo[],
  zone: string,
  traits: readonly Trait[]
): InsightFinding[] {
  const n = group.length
  const scored: Scored[] = []
  const otherName = kind === 'common_best' ? 'Worst' : 'Best'
  for (const trait of traits) {
    if (trait.kind === 'category') {
      const mine = categoryValues(trait, group, zone)
      const theirs = categoryValues(trait, other, zone)
      for (const [value, ids] of mine) {
        // Lacking something (no emoji, no question mark) isn't much of a shared trait.
        if (trait.yesNo && value === 'no') continue
        if (ids.length < 3 || ids.length / n < COMMON_SHARE) continue
        const otherCount = theirs.get(value)?.length ?? 0
        const otherShare = otherCount / Math.max(1, other.length)
        // Most of both groups do it: a habit (see habitsOf), not something that sets this group apart.
        if (otherShare >= COMMON_SHARE) continue
        const share = ids.length / n
        scored.push({
          score: share + (share - otherShare) / 2,
          finding: {
            kind,
            about: aboutOf(trait.key),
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
      const label = trait.label.charAt(0).toUpperCase() + trait.label.slice(1)
      scored.push({
        score: 0.5,
        finding: {
          kind,
          about: aboutOf(trait.key),
          text: lo === hi ? `${label}: ${lo}.` : `${label}: usually ${fromTo(lo, hi)}.`,
          detail:
            `Half of them fall in that range; median ${trait.format(median(values))}` +
            (otherValues.length > 0
              ? `, ${otherName.toLowerCase()} videos ${trait.format(median(otherValues))}.`
              : '.'),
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

/** What most of the best and most of the worst share ("autoposts"): how the channel posts. */
function habitsOf(
  best: readonly InsightVideo[],
  worst: readonly InsightVideo[],
  zone: string,
  traits: readonly Trait[]
): string[] {
  const habits: string[] = []
  for (const trait of traits) {
    if (trait.kind !== 'category') continue
    const b = categoryValues(trait, best, zone)
    const w = categoryValues(trait, worst, zone)
    for (const [value, ids] of b) {
      if (trait.yesNo && value === 'no') continue
      const wCount = w.get(value)?.length ?? 0
      if (ids.length / best.length >= COMMON_SHARE && wCount / worst.length >= COMMON_SHARE) {
        habits.push(trait.phrase(value))
      }
    }
  }
  return habits
}

/** How two compared groups are named in findings. */
interface GroupNames {
  kind: 'difference' | 'barely_shown'
  /** Sentence subjects: "Best videos", "Barely shown Shorts". */
  a: string
  b: string
  /** Short labels for the numbers: "Best", "Barely shown". */
  aShort: string
  bShort: string
}

const BEST_VS_WORST: GroupNames = {
  kind: 'difference',
  a: 'Best videos',
  b: 'Worst videos',
  aShort: 'Best',
  bShort: 'Worst'
}

/** What one group does differently from another (best vs. worst, barely shown vs. the rest). */
function differenceFindings(
  best: readonly InsightVideo[],
  worst: readonly InsightVideo[],
  zone: string,
  traits: readonly Trait[],
  names: GroupNames = BEST_VS_WORST
): InsightFinding[] {
  const scored: Scored[] = []
  for (const trait of traits) {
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
            kind: names.kind,
            about: aboutOf(trait.key),
            text: `${bestLeans ? names.a : names.b} are more often ${trait.phrase(value)}.`,
            detail: `${names.aShort}: ${bIds.length} of ${best.length}. ${names.bShort}: ${wIds.length} of ${worst.length}.`,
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
          kind: names.kind,
          about: aboutOf(trait.key),
          text: `${names.a} ${bm > wm ? trait.higher : trait.lower}.`,
          detail: `Median: ${names.aShort.toLowerCase()} ${(trait.short ?? trait.format)(bm)}, ${names.bShort.toLowerCase()} ${(trait.short ?? trait.format)(wm)}.`,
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

/**
 * Videos YouTube barely showed (fewer than BARELY_SHOWN_VIEWS views) against every other
 * compared video, on the things you decide: was it when they went up, their length, title,
 * game, layout or clip? Null when either side has fewer than MIN_GROUP videos.
 */
export function barelyShownFindings(
  ranked: readonly InsightVideo[],
  format: InsightFormat,
  zone: string,
  traits: readonly Trait[]
): InsightsReport['barelyShown'] {
  const low = ranked.filter((v) => v.views < BARELY_SHOWN_VIEWS)
  const rest = ranked.filter((v) => v.views >= BARELY_SHOWN_VIEWS)
  if (low.length < MIN_GROUP || rest.length < MIN_GROUP) return null
  const plural = format === 'shorts' ? 'Shorts' : 'videos'
  const findings = differenceFindings(
    low,
    rest,
    zone,
    traits.filter((t) => aboutOf(t.key) === 'choice'),
    {
      kind: 'barely_shown',
      a: `Barely shown ${plural}`,
      b: `${plural.charAt(0).toUpperCase()}${plural.slice(1)} that got views`,
      aShort: 'Barely shown',
      bShort: 'The rest'
    }
  )
  return { count: low.length, findings }
}

// ---------------------------------------------------------------------------------------
// Posting-time heatmap
// ---------------------------------------------------------------------------------------

function blockOfHour(hour: number): number {
  return Math.floor(hour / HEATMAP_BLOCK_HOURS)
}

/** "Saturday 6–9 pm". */
export function windowLabel(weekday: number, block: number): string {
  const day = weekday === 0 ? 'Any day' : (WEEKDAYS[weekday - 1] ?? '?')
  return `${day} ${HEATMAP_BLOCK_LABELS[block] ?? '?'}`
}

/**
 * Median score by weekday and 3-hour block over every compared video, the best windows that
 * have enough videos, and how each autopost rule's posting windows have done.
 */
export function heatmap(
  ranked: readonly InsightVideo[],
  zone: string,
  rules: readonly RuleSlots[] = []
): InsightHeatmap {
  const byCell = new Map<string, number[]>()
  const keyOf = (weekday: number, block: number) => `${weekday}:${block}`
  const add = (key: string, score: number) => byCell.set(key, [...(byCell.get(key) ?? []), score])
  for (const v of ranked) {
    const t = localTime(v, zone)
    add(keyOf(t.weekday, blockOfHour(t.hour)), v.score)
    // Weekday 0: the same window pooled over every day, for channels with few uploads per square.
    add(keyOf(0, blockOfHour(t.hour)), v.score)
  }
  const cells: HeatCell[] = []
  for (let weekday = 0; weekday <= 7; weekday++) {
    for (let block = 0; block < HEATMAP_BLOCK_LABELS.length; block++) {
      const scores = byCell.get(keyOf(weekday, block)) ?? []
      cells.push({
        weekday,
        block,
        count: scores.length,
        score: scores.length > 0 ? median(scores) : null
      })
    }
  }
  // Only windows that beat a typical upload count as "best".
  const best = cells
    .filter((c) => c.count >= HEATMAP_MIN_COUNT && (c.score ?? 0) > 1)
    .sort(
      (a, b) =>
        (b.score ?? 0) - (a.score ?? 0) ||
        b.count - a.count ||
        Number(a.weekday === 0) - Number(b.weekday === 0)
    )
    .slice(0, 3)
  return {
    cells,
    best,
    rules: rules.map((rule) => {
      const ruleCells = new Map<string, { weekday: number; block: number }>()
      for (const weekday of rule.weekdays) {
        for (const slot of rule.slots) {
          const hour = Number(slot.split(':')[0])
          if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
          ruleCells.set(keyOf(weekday, blockOfHour(hour)), { weekday, block: blockOfHour(hour) })
        }
      }
      const scores = [...ruleCells.keys()].flatMap((key) => byCell.get(key) ?? [])
      return {
        name: rule.name,
        cells: [...ruleCells.values()],
        count: scores.length,
        score: scores.length > 0 ? median(scores) : null
      }
    })
  }
}

// ---------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------

/** "3.2×", "0.4×", "0.05×". */
export function formatTimes(x: number): string {
  if (x >= 10) return `${Math.round(x)}×`
  if (x < 0.01) return 'under 0.01×'
  if (x >= 1) return `${x.toFixed(1)}×`
  return `${x >= 0.1 ? x.toFixed(1) : x.toFixed(2)}×`
}

/** % of a video's views that came from YouTube recommending it (the feed for its format). */
function feedShare(v: InsightVideo, format: InsightFormat): number | null {
  if (!v.traffic) return null
  return format === 'shorts' ? v.traffic.shorts_feed : v.traffic.browse + v.traffic.suggested
}

/** Where a group's views mostly came from, apart from the feed. */
function mainOtherSource(
  group: readonly InsightVideo[],
  format: InsightFormat
): TrafficGroup | null {
  const feed: TrafficGroup[] = format === 'shorts' ? ['shorts_feed'] : ['browse', 'suggested']
  const withTraffic = group.filter((v) => v.traffic)
  if (withTraffic.length === 0) return null
  const totals = TRAFFIC_GROUPS.filter((g) => !feed.includes(g) && g !== 'other').map(
    (g) => [g, withTraffic.reduce((sum, v) => sum + (v.traffic?.[g] ?? 0), 0)] as const
  )
  const [top] = [...totals].sort((a, b) => b[1] - a[1])
  return top && top[1] > 0 ? top[0] : null
}

/** The report in a few plain sentences: how far apart the groups are, why, and what to try. */
export function summarize(
  format: InsightFormat,
  ranked: readonly InsightVideo[],
  best: readonly InsightVideo[],
  worst: readonly InsightVideo[],
  differences: readonly InsightFinding[],
  barelyShown: InsightsReport['barelyShown'],
  heat: InsightHeatmap | null = null
): string[] {
  const shorts = format === 'shorts'
  const plural = shorts ? 'Shorts' : 'videos'
  const one = shorts ? 'Short' : 'video'
  const lines = [
    `Your best ${best.length} ${plural} got ${formatTimes(median(best.map((v) => v.score)))} the views ` +
      `of a typical ${one} the same age; your worst ${worst.length} got ` +
      `${formatTimes(median(worst.map((v) => v.score)))}.`
  ]

  const bestFeed = best.map((v) => feedShare(v, format)).filter((x): x is number => x !== null)
  const worstFeed = worst.map((v) => feedShare(v, format)).filter((x): x is number => x !== null)
  if (bestFeed.length >= MIN_GROUP && worstFeed.length >= MIN_GROUP) {
    const b = median(bestFeed)
    const w = median(worstFeed)
    if (b - w >= 20) {
      const where = shorts ? 'the Shorts feed' : 'Home and suggested videos'
      const other = mainOtherSource(worst, format)
      lines.push(
        `YouTube barely showed your worst ${plural} in ${where}: typically ${Math.round(w)}% of ` +
          `their views came from there, against ${Math.round(b)}% for your best.` +
          (other === 'channel'
            ? ' Most of their views came from your channel page instead, so from people who already follow you.'
            : other
              ? ` More of their views came from ${TRAFFIC_LABELS[other]} instead.`
              : '') +
          (shorts
            ? ' The feed shows a Short to more people when the first viewers keep watching, so the first seconds matter most.'
            : '')
      )
    }
  }

  const low = ranked.filter((v) => v.views < BARELY_SHOWN_VIEWS).length
  if (low > 0) {
    const top = barelyShown?.findings[0]
    lines.push(
      `${low} of your ${ranked.length} ${plural} got fewer than ${BARELY_SHOWN_VIEWS} views: ` +
        `YouTube barely showed ${low === 1 ? 'it' : 'them'}.` +
        (top
          ? ` Clearest difference from the rest: ${top.text.charAt(0).toLowerCase()}${top.text.slice(1).replace(/\.$/, '')}` +
            (top.strength === 'possible' ? ' (could still be chance).' : '.')
          : barelyShown
            ? ' Nothing you decide (time, length, title, game, layout) clearly sets them apart, so look at the topic and the first seconds.'
            : '')
    )
  }

  const choice = differences.find((f) => f.about === 'choice')
  const top = heat?.best[0]
  if (top?.score && top.score >= 1.5) {
    // A rule whose windows do half as well as the best one or worse.
    const slow = heat?.rules.find(
      (r) => r.count >= HEATMAP_MIN_COUNT && r.score !== null && (top.score ?? 0) >= 2 * r.score
    )
    lines.push(
      `Best posting window so far: ${windowLabel(top.weekday, top.block).replace(/^Any day/, 'any day')}, ` +
        `${formatTimes(top.score)} typical over ${top.count} ${plural}.` +
        (slow?.score
          ? ` Your autopost rule "${slow.name}" posts in windows that have done ${formatTimes(slow.score)}.`
          : '')
    )
  }

  if (choice) {
    const sentence = choice.text.replace(/\.$/, '')
    lines.push(
      `Clearest difference you control: ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}` +
        (choice.strength === 'possible' ? ' (could still be chance).' : '.')
    )
  } else {
    lines.push(
      'Nothing you control (posting time, length, title, game, layout, clip) clearly separates ' +
        'the two groups yet. Copy for Claude to look at titles and topics.'
    )
  }
  return lines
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
    comparedVideos: ranked.length,
    medianViewsPerDay: median(ranked.map((v) => v.viewsPerDay)),
    notes: args.notes ?? []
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
      summary: [],
      habits: [],
      barelyShown: null,
      best: [],
      worst: [],
      commonBest: [],
      commonWorst: [],
      differences: [],
      breakdowns: [],
      heatmap: null,
      prompt: ''
    }
  }
  const traits = traitsFor(args.format)
  const best = ranked.slice(0, size)
  const worst = ranked.slice(-size).reverse()
  const differences = differenceFindings(best, worst, args.zone, traits)
  const barelyShown = barelyShownFindings(ranked, args.format, args.zone, traits)
  const heat = heatmap(ranked, args.zone, args.rules)
  const analysis: InsightsAnalysis = {
    ...base,
    groupSize: size,
    notEnough: null,
    summary: summarize(args.format, ranked, best, worst, differences, barelyShown, heat),
    habits: habitsOf(best, worst, args.zone, traits),
    barelyShown,
    best,
    worst,
    commonBest: commonFindings('common_best', best, worst, args.zone, traits),
    commonWorst: commonFindings('common_worst', worst, best, args.zone, traits),
    differences,
    breakdowns: breakdowns(ranked, args.format, args.zone),
    heatmap: heat,
    prompt: ''
  }
  return { ...analysis, prompt: claudePrompt(analysis, args.channelTitle, args.zone) }
}

/** The best and worst groups' video ids, before any extra data is fetched for them. */
export function groupIds(
  videos: readonly InsightCandidate[],
  format: InsightFormat,
  window: InsightWindow,
  now: Date
): string[] {
  const ranked = rankVideos(videos, format, window, now)
  const size = groupSizeFor(ranked.length)
  if (size === 0) return []
  return [...ranked.slice(0, size), ...ranked.slice(-size)].map((v) => v.videoId)
}

// ---------------------------------------------------------------------------------------
// Copy for Claude
// ---------------------------------------------------------------------------------------

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

const pctOrDash = (n: number | null | undefined) =>
  n === null || n === undefined ? '–' : `${Math.round(n)}%`

function videoTable(videos: readonly InsightVideo[], format: InsightFormat, zone: string): string {
  const shorts = format === 'shorts'
  const hook = hookSeconds(format)
  const rows = videos.map((v, i) => {
    const when = localTime(v, zone).toFormat('ccc LLL d yyyy, h:mm a')
    const likes = per1k(v.likes, v.views)
    const shares = per1k(v.shares, v.views)
    const stayed =
      v.engagedViews === null || v.views <= 0
        ? null
        : Math.min(100, (v.engagedViews / v.views) * 100)
    const r = v.retention
    const clip =
      v.clipViews === null
        ? '–'
        : `${Math.round(v.clipViews)} views${v.clipAgeDays === null ? '' : `, posted ${oneDecimal(v.clipAgeDays)}d later`}`
    const cells = [
      String(i + 1),
      cell(v.title),
      when,
      formatSeconds(v.durationSec),
      String(Math.round(v.views)),
      formatTimes(v.score),
      ...(shorts ? [pctOrDash(stayed)] : []),
      pctOrDash(v.averageViewPercentage),
      r ? `${Math.round(r.atHook)}% / ${Math.round(r.atHalf)}% / ${Math.round(r.atEnd)}%` : '–',
      r ? formatSeconds(r.biggestDropSec) : '–',
      cell(topTraffic(v.traffic) ?? '–'),
      likes === null ? '–' : oneDecimal(likes),
      shares === null ? '–' : oneDecimal(shares),
      cell(v.game ?? '–'),
      clip,
      v.layout ? (LAYOUT_NAMES[v.layout] ?? v.layout) : '–',
      `https://youtu.be/${v.videoId}`
    ]
    return `| ${cells.join(' | ')} |`
  })
  const headers = [
    '#',
    'Title',
    'Published',
    'Length',
    'Views',
    'Vs typical',
    ...(shorts ? ['Stayed (not swiped)'] : []),
    'Avg % viewed',
    `Still watching at ${hook}s / half / end`,
    'Biggest drop at',
    'Top traffic source',
    'Likes/1k',
    'Shares/1k',
    'Game',
    'Twitch clip',
    'Layout',
    'Link'
  ]
  return [`| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`, ...rows].join(
    '\n'
  )
}

function findingLines(findings: readonly InsightFinding[]): string {
  if (findings.length === 0) return '- (nothing stood out)'
  return findings.map((f) => `- ${f.text} ${f.detail}`).join('\n')
}

/** Posting windows for Copy for Claude: every window used, plus the autopost rules' windows. */
function heatmapLines(heat: InsightHeatmap): string {
  const used = heat.cells.filter((c) => c.count > 0)
  return [
    '## Posting windows (weekday × 3-hour block, my time zone; score vs. typical, video count)',
    '',
    ...used.map(
      (c) => `- ${windowLabel(c.weekday, c.block)}: ${formatTimes(c.score ?? 0)} (${c.count})`
    ),
    ...heat.rules.map(
      (r) =>
        `- Autopost rule "${cell(r.name)}" (posts in ${r.cells.length} of these windows each week): ` +
        (r.score === null
          ? 'no videos in those windows yet'
          : `${formatTimes(r.score)} over ${r.count}`)
    )
  ].join('\n')
}

function breakdownLines(items: readonly InsightBreakdown[]): string {
  return items
    .map((b) =>
      [
        `${b.title}:`,
        ...b.rows.map(
          (r) =>
            `- ${r.label}: ${r.count} video${r.count === 1 ? '' : 's'}, median ${oneDecimal(r.medianViewsPerDay)} views/day (${r.relative.toFixed(1)}× typical)`
        )
      ].join('\n')
    )
    .join('\n\n')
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
  const hook = hookSeconds(analysis.format)
  return [
    `I run the YouTube channel "${cell(channelTitle)}". Below are my best and worst ${what}, ` +
      `ranked by views compared with my other ${what} of a similar age, since older videos have ` +
      `had longer to collect views ("Vs typical": 2× = twice the views a typical one that age has). ` +
      `That's ${analysis.comparedVideos} public ${what} from ${window}, each at least ${MIN_AGE_DAYS} ` +
      `days old; times are ${zone}.`,
    '',
    'Please give me an in-depth analysis:',
    '1. What my best videos have in common with each other.',
    '2. What my worst videos have in common with each other.',
    '3. What my best videos do differently from my worst ones, if anything clearly stands out.',
    '4. Why the winners won: is it the hook (viewers kept in the first seconds), the topic, the ' +
      'title, the timing, or where YouTube showed them (traffic source)? Separate cause from effect: ' +
      'a video YouTube pushed to the Shorts feed gets more views because it held viewers, not the other way round.',
    '5. What the breakdowns over all my videos say about posting day, time, length and games.',
    '',
    'Look closely at the titles (wording, hooks, length, style), topics and games, length, posting ' +
      `day and time, retention (still watching at ${hook}s, halfway and at the end, and where the ` +
      'biggest drop is), traffic sources, and engagement. Point to specific videos as evidence. If a ' +
      'pattern rests on only a few videos, or the groups look too alike to tell apart, say so instead ' +
      'of guessing. Then finish with 3 to 5 concrete, testable things I should try next, most promising first.',
    '',
    `## Best ${n} (most views for their age)`,
    videoTable(analysis.best, analysis.format, zone),
    '',
    `## Worst ${n} (fewest views for their age)`,
    videoTable(analysis.worst, analysis.format, zone),
    '',
    `Retention: % of viewers who started that are still watching (YouTube's audienceWatchRatio; ` +
      'replays can push it over 100%). "Stayed" is engaged views ÷ views: plays that weren\'t ' +
      'swiped away right away.',
    '',
    ...(analysis.heatmap ? [heatmapLines(analysis.heatmap), ''] : []),
    '## Breakdowns over all compared videos',
    '',
    breakdownLines(analysis.breakdowns),
    '',
    '## Simple counts ChannelDeck already worked out (check them, don’t just repeat them)',
    '',
    'Summary:',
    ...analysis.summary.map((line) => `- ${line}`),
    '',
    ...(analysis.habits.length > 0
      ? [
          `Both groups mostly: ${analysis.habits.join('; ')} (habits, so they don't explain the gap).`,
          ''
        ]
      : []),
    'Best videos have in common:',
    findingLines(analysis.commonBest),
    '',
    'Worst videos have in common:',
    findingLines(analysis.commonWorst),
    '',
    'Differences between the groups (Strong = p < 0.05, Possible = p < 0.2):',
    findingLines(analysis.differences),
    ...(analysis.barelyShown
      ? [
          '',
          `Barely shown (${analysis.barelyShown.count} with under ${BARELY_SHOWN_VIEWS} views) vs. all the rest, on things I decide:`,
          findingLines(analysis.barelyShown.findings)
        ]
      : []),
    ''
  ].join('\n')
}

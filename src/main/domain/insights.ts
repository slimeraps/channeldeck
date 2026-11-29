import { DateTime } from 'luxon'
import {
  type InsightBreakdown,
  type InsightFinding,
  type InsightFormat,
  type InsightRetention,
  type InsightsReport,
  type InsightVideo,
  type InsightWindow,
  TRAFFIC_GROUPS,
  TRAFFIC_LABELS,
  type TrafficGroup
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
const MAX_DIFFERENCES = 15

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
  /** Things the service couldn't read, passed through to the report. */
  notes?: string[]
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
  zone: string,
  channelMedian: number
): InsightBreakdown | null {
  const rows = buckets
    .map((b) => {
      const values = videos.filter((v) => b.test(v, zone)).map((v) => v.viewsPerDay)
      const med = median(values)
      return {
        label: b.label,
        count: values.length,
        medianViewsPerDay: med,
        relative: channelMedian > 0 ? med / channelMedian : 0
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

/** Median views per day by posting day, time, length, title length, game and source. */
export function breakdowns(
  videos: readonly InsightVideo[],
  format: InsightFormat,
  zone: string
): InsightBreakdown[] {
  const channelMedian = median(videos.map((v) => v.viewsPerDay))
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
      zone,
      channelMedian
    ),
    breakdown(
      'time',
      'By posting time',
      videos,
      TIME_SLOTS.map((slot) => ({
        label: capitalize(slot.replace(/^the /, '')),
        test: (v, z) => timeOfDay(localTime(v, z).hour) === slot
      })),
      zone,
      channelMedian
    ),
    breakdown('length', 'By length', videos, lengthBuckets(format), zone, channelMedian),
    breakdown('title', 'By title length', videos, TITLE_BUCKETS, zone, channelMedian),
    breakdown(
      'game',
      'By game',
      videos,
      valueBuckets(videos, (v) => v.game),
      zone,
      channelMedian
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
      zone,
      channelMedian
    )
  ].filter((b): b is InsightBreakdown => b !== null)
}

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
  zone: string,
  traits: readonly Trait[]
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
      best: [],
      worst: [],
      commonBest: [],
      commonWorst: [],
      differences: [],
      breakdowns: [],
      prompt: ''
    }
  }
  const traits = traitsFor(args.format)
  const best = ranked.slice(0, size)
  const worst = ranked.slice(-size).reverse()
  const analysis: InsightsAnalysis = {
    ...base,
    groupSize: size,
    notEnough: null,
    best,
    worst,
    commonBest: commonFindings('common_best', best, worst, args.zone, traits),
    commonWorst: commonFindings('common_worst', worst, best, args.zone, traits),
    differences: differenceFindings(best, worst, args.zone, traits),
    breakdowns: breakdowns(ranked, args.format, args.zone),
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
      oneDecimal(v.viewsPerDay),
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
    'Views/day',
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
      `ranked by views per day since publishing (${analysis.comparedVideos} public ${what} from ${window}, ` +
      `each at least ${MIN_AGE_DAYS} days old; times are ${zone}; the typical video gets ` +
      `${oneDecimal(analysis.medianViewsPerDay)} views per day).`,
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
      'of guessing. Finish with 3 to 5 concrete, testable things I should try next, most promising first.',
    '',
    `## Best ${n} (highest views per day)`,
    videoTable(analysis.best, analysis.format, zone),
    '',
    `## Worst ${n} (lowest views per day)`,
    videoTable(analysis.worst, analysis.format, zone),
    '',
    `Retention: % of viewers who started that are still watching (YouTube's audienceWatchRatio; ` +
      'replays can push it over 100%). "Stayed" is engaged views ÷ views: plays that weren\'t ' +
      'swiped away right away.',
    '',
    '## Breakdowns over all compared videos',
    '',
    breakdownLines(analysis.breakdowns),
    '',
    '## Simple counts ChannelDeck already worked out (check them, don’t just repeat them)',
    '',
    'Best videos have in common:',
    findingLines(analysis.commonBest),
    '',
    'Worst videos have in common:',
    findingLines(analysis.commonWorst),
    '',
    'Differences between the groups (Strong = p < 0.05, Possible = p < 0.2):',
    findingLines(analysis.differences),
    ''
  ].join('\n')
}

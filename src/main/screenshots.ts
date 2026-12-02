import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { DateTime } from 'luxon'
import type { AnalyticsApi } from './google/analytics'
import type { VideoDetails, YouTubeApi } from './google/youtube'
import type { PostEvent } from './domain/postState'
import { quotaDayFor } from './domain/quota'
import { emitToRenderer } from './appWindow'
import type { Repos } from './db/repos'
import { logger } from './logger'
import { runFfmpeg } from './media/ffmpeg'

/**
 * Dev-only screenshot mode for UI work (CHANNELDECK_SCREENSHOTS=<empty folder>, from source
 * only). Runs in that throwaway data folder with Dry Run on, starts no jobs and makes no
 * Google or Twitch calls. Captures every screen empty, fills the database with demo data,
 * captures every screen again, then quits. PNGs land in <folder>/shots.
 */

const DAY = 86_400_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------------------
// Demo data
// ---------------------------------------------------------------------------------------

/** Made-up YouTube Analytics tables (screenshot mode makes no Google calls). */
export function demoAnalyticsApi(): AnalyticsApi {
  return {
    async query(q) {
      const start = DateTime.fromISO(q.startDate, { zone: 'UTC' })
      // Like the real thing, the last two days aren't processed yet.
      const end = DateTime.fromISO(q.endDate, { zone: 'UTC' }).minus({ days: 2 })
      const days: string[] = []
      for (let d = start; d <= end; d = d.plus({ days: 1 })) days.push(d.toISODate() as string)
      const views = days.map((_, i) => Math.round(900 + 600 * Math.sin(i / 3) + ((i * 137) % 400)))
      const total = views.reduce((a, b) => a + b, 0)
      const dim = q.dimensions?.[0]
      if (dim === 'day') {
        return {
          columnHeaders: [
            { name: 'day' },
            { name: 'views' },
            { name: 'estimatedMinutesWatched' },
            { name: 'subscribersGained' },
            { name: 'subscribersLost' }
          ],
          rows: days.map((day, i) => [
            day,
            views[i] ?? 0,
            (views[i] ?? 0) * 0.6,
            8 + (i % 5),
            i % 3
          ])
        }
      }
      if (dim === 'video') {
        return {
          columnHeaders: [
            { name: 'video' },
            { name: 'views' },
            { name: 'estimatedMinutesWatched' },
            { name: 'averageViewDuration' },
            { name: 'likes' },
            { name: 'subscribersGained' }
          ],
          rows: TITLES.slice(0, 8).map((_, i) => {
            const v = Math.round(total / (2 + i * 1.6))
            return [`DEMO-video-${i}`, v, v * 0.55, 38 - i * 2, Math.round(v / 22), 12 - i]
          })
        }
      }
      return {
        columnHeaders: [
          { name: 'views' },
          { name: 'estimatedMinutesWatched' },
          { name: 'averageViewDuration' },
          { name: 'subscribersGained' },
          { name: 'subscribersLost' },
          { name: 'likes' }
        ],
        rows: [[total, total * 0.6, 36, days.length * 10, days.length, Math.round(total / 25)]]
      }
    }
  }
}

/** Titles for the demo videos above. */
export function demoVideoTitles(ids: string[]): Map<string, string> {
  return new Map(ids.map((id) => [id, TITLES[Number(id.split('-').at(-1)) % TITLES.length] ?? id]))
}

const TITLES = [
  'INSANE 1v4 clutch on Dust',
  'chat made me do it',
  'The cleanest flick you will ever see in your entire life, no really, watch till the end',
  'MW4 Day 9: the mech that would not die',
  'rage quit speedrun any%',
  'he really thought he had me',
  'POV: you trust your teammate',
  'raid boss down on the first try??',
  'funniest fail of the week',
  'tiny clip big laugh',
  'when the lag hits at the worst moment',
  'Ranked grind, episode 47'
]

/**
 * Made-up uploads for video insights: 40 videos, the evening ones with short titles doing
 * best and a few barely shown, so the Insights tab has patterns to show.
 */
export function demoInsightsYouTube(channelId: string): YouTubeApi {
  const now = Date.now()
  const videos: VideoDetails[] = Array.from({ length: 40 }, (_, i) => {
    const evening = i % 3 === 0
    const title = TITLES[i % TITLES.length] ?? 'clip'
    const published = new Date(now - (4 + i * 2) * DAY)
    published.setHours(evening ? 19 : 10, 0, 0, 0)
    const boost = (evening ? 3 : 1) * (title.length < 30 ? 2 : 1)
    return {
      id: `demo-video-${i}`,
      title,
      publishedAt: published.toISOString(),
      durationSec: 20 + ((i * 7) % 40),
      tagCount: i % 5,
      thumbnailUrl: null,
      // A few morning uploads YouTube barely showed, so "Why … barely got shown" has data.
      views:
        i % 5 === 2 && !evening
          ? 6 + (i % 30)
          : Math.round((400 + ((i * 37) % 300)) * boost * (4 + i * 2)),
      likes: 30 * boost + i,
      comments: 4 * boost,
      privacyStatus: 'public',
      wasLive: false
    }
  })
  return {
    channelsMine: async () => [
      { channelId, title: 'Demo', handle: null, avatarUrl: null, uploadsPlaylistId: 'UU-demo' }
    ],
    playlistVideoIds: async () => videos.map((v) => v.id),
    videoDetails: async (ids: string[]) => videos.filter((v) => ids.includes(v.id))
  } as unknown as YouTubeApi // only what the insights service calls
}

/**
 * Made-up YouTube Analytics for the insights demo videos: every third one (the evening ones)
 * has a strong hook and comes from the Shorts feed.
 */
export function demoInsightsAnalyticsApi(): AnalyticsApi {
  const index = (id: string) => Number(id.split('-').at(-1))
  const strong = (id: string) => index(id) % 3 === 0
  const ids = (filters?: string) => (filters ?? '').replace('video==', '').split(',')
  return {
    async query(q) {
      const dims = q.dimensions ?? []
      if (dims[0] === 'elapsedVideoTimeRatio') {
        const id = ids(q.filters)[0] ?? ''
        const drop = strong(id) ? 0.12 : 0.45
        return {
          columnHeaders: [{ name: 'elapsedVideoTimeRatio' }, { name: 'audienceWatchRatio' }],
          rows: Array.from({ length: 100 }, (_, i) => {
            const ratio = (i + 1) / 100
            return [ratio, 1 - (ratio > 0.05 ? drop : 0) - ratio * 0.3]
          })
        }
      }
      if (dims.includes('insightTrafficSourceType')) {
        return {
          columnHeaders: [
            { name: 'video' },
            { name: 'insightTrafficSourceType' },
            { name: 'views' }
          ],
          rows: ids(q.filters).flatMap((id) => [
            [id, 'SHORTS', strong(id) ? 900 : 250],
            [id, 'SUBSCRIBER', 60],
            [id, 'YT_CHANNEL', strong(id) ? 20 : 180],
            [id, 'YT_SEARCH', 20]
          ])
        }
      }
      return {
        columnHeaders: [
          { name: 'video' },
          { name: 'creatorContentType' },
          { name: 'views' },
          { name: 'averageViewPercentage' },
          { name: 'shares' },
          { name: 'subscribersGained' },
          { name: 'engagedViews' }
        ],
        rows: ids(q.filters).map((id) => [
          id,
          'SHORTS',
          1000,
          strong(id) ? 88 : 54,
          strong(id) ? 12 : 3,
          strong(id) ? 9 : 2,
          strong(id) ? 780 : 420
        ])
      }
    }
  }
}

/** Settings and the Google client file a set-up Mac would have (fake values, never used). */
export function prepareDemoFolder(dir: string, repos: Repos): void {
  writeFileSync(
    join(dir, 'google-client.json'),
    JSON.stringify({
      installed: {
        client_id: 'demo-client.apps.googleusercontent.com',
        client_secret: 'demo-not-a-secret',
        project_id: 'channeldeck-demo'
      }
    })
  )
  repos.settings.update({ dryRun: true, clipsRoot: join(dir, 'clips') })
}

export async function seedDemoData(dir: string, repos: Repos): Promise<void> {
  const now = Date.now()
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()
  const clipsRoot = join(dir, 'clips')
  mkdirSync(join(clipsRoot, 'demo'), { recursive: true })

  // A short video and a few differently colored thumbnails for the clip bank.
  const video = join(clipsRoot, 'demo', 'demo_landscape.mp4')
  // A spoken line (macOS's voice) so auto captions have something to hear.
  const speech = join(clipsRoot, 'demo', 'speech.aiff')
  let spoken = false
  try {
    execFileSync('say', ['-o', speech, 'No way, that was the cleanest play of the night.'])
    spoken = true
  } catch {
    // Not on a Mac with speech: the demo video stays silent.
  }
  await runFfmpeg([
    '-hide_banner',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30:duration=3',
    ...(spoken ? ['-i', speech, '-c:a', 'aac', '-af', 'apad', '-t', '3'] : []),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    video
  ])
  // A vertical version for some clips, so the clip viewer can switch between the two.
  const portraitVideo = join(clipsRoot, 'demo', 'demo_portrait.mp4')
  await runFfmpeg([
    '-hide_banner',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=720x1280:rate=30:duration=3',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    portraitVideo
  ])
  // The caption model, when given (it's 190 MB, so screenshots only use one you already have).
  const model = process.env['CHANNELDECK_DEMO_WHISPER_MODEL']
  if (model && existsSync(model)) {
    mkdirSync(join(dir, 'models'), { recursive: true })
    copyFileSync(model, join(dir, 'models', 'ggml-small.en-q5_1.bin'))
  }
  const thumbs: string[] = []
  for (const [i, color] of [
    '0x6366f1',
    '0xec4899',
    '0x22c55e',
    '0xf59e0b',
    '0x06b6d4',
    '0xef4444'
  ].entries()) {
    const thumb = join(clipsRoot, 'demo', `thumb_${i}.jpg`)
    await runFfmpeg([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:size=480x272,drawgrid=w=60:h=34:t=1:c=white@0.25`,
      '-frames:v',
      '1',
      thumb
    ])
    thumbs.push(thumb)
  }

  // Two images in the editor's sticker library: a round pink "logo" with a transparent
  // background, and a small animated GIF.
  const assets = join(dir, 'editor-assets')
  mkdirSync(assets, { recursive: true })
  const logo = 'dea55e7000000000000000a1.png'
  const gif = 'dea55e7000000000000000a2.gif'
  await runFfmpeg([
    '-hide_banner',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    "color=c=0xffa6c9:s=256x256,format=rgba,geq=r='255':g='166':b='201':a='if(lt(hypot(X-128,Y-128),120),255,0)'",
    '-frames:v',
    '1',
    join(assets, logo)
  ])
  await runFfmpeg([
    '-hide_banner',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=s=160x160:r=10:d=1',
    join(assets, gif)
  ])
  repos.editorAssets.create({ name: 'Channel logo', fileName: logo, width: 256, height: 256 })
  repos.editorAssets.create({ name: 'Hype GIF', fileName: gif, width: 160, height: 160 })

  repos.settings.update({
    setupConsentConfirmed: true,
    setupClipFolderConfirmed: true,
    twitchClientId: 'demo-twitch-client'
  })

  const main = repos.accounts.create({
    channelId: 'UC_DEMO_MAIN',
    channelTitle: 'Slime Raps',
    channelHandle: '@slimeraps',
    color: '#6366f1',
    defaultsJson: { categoryId: '20', tags: ['gaming'], madeForKids: false }
  })
  const shorts = repos.accounts.create({
    channelId: 'UC_DEMO_SHORTS',
    channelTitle: 'Slime Raps Shorts',
    channelHandle: '@slimerapsshorts',
    color: '#ec4899',
    defaultsJson: { categoryId: '20', tags: ['shorts'], madeForKids: false }
  })
  const partner = repos.accounts.create({
    channelId: 'UC_DEMO_PARTNER',
    channelTitle: 'Laykdreki Clips Archive (long channel name)',
    color: '#22c55e'
  })
  repos.accounts.setTokenStatus(partner.id, 'needs_reauth')

  const tw1 = repos.twitchAccounts.create({
    broadcasterId: '900001',
    login: 'slimeraps',
    displayName: 'slimeraps',
    editorId: '900001',
    color: '#8b5cf6'
  })
  const tw2 = repos.twitchAccounts.create({
    broadcasterId: '900002',
    login: 'laykdreki',
    displayName: 'Laykdreki',
    editorId: '900001',
    color: '#f59e0b'
  })
  repos.games.upsertMany([
    { id: '32399', name: 'Counter-Strike' },
    { id: '1234', name: 'MechWarrior 4' },
    { id: '5555', name: 'Just Chatting' }
  ])

  const clipIds: string[] = []
  const games = ['32399', '1234', '5555']
  for (let i = 0; i < 140; i++) {
    const account = i % 3 === 0 ? tw2 : tw1
    const id = `DemoClip${i}`
    clipIds.push(id)
    repos.clips.upsertMany([
      {
        id,
        twitchAccountId: account.id,
        title: TITLES[i % TITLES.length] as string,
        gameId: games[i % games.length] as string,
        creatorName: ['clipperdude', 'modsquad', 'night_owl'][i % 3] as string,
        viewCount: (i * 137) % 4200,
        durationSec: 12 + ((i * 7) % 48),
        createdAtUtc: iso(-(i * 0.45 + 0.2) * DAY),
        vodOffset: null,
        videoId: null,
        isFeatured: i % 11 === 0,
        url: `https://clips.twitch.tv/${id}`,
        thumbnailUrl: null
      }
    ])
    const status = i % 23 === 5 ? 'failed' : i % 29 === 7 ? 'not_downloadable' : 'downloaded'
    repos.clips.setDownload(id, {
      downloadStatus: status,
      ...(status === 'downloaded'
        ? {
            // Every fourth clip has both versions, DemoClip1 only the vertical one.
            landscapePath: i === 1 ? null : video,
            portraitPath: i % 4 === 0 || i === 1 ? portraitVideo : null,
            thumbPath: thumbs[i % thumbs.length],
            fileSize: 18_000_000
          }
        : { downloadError: status === 'failed' ? 'Twitch returned HTTP 503' : null })
    })
  }
  repos.clips.setHidden(['DemoClip3', 'DemoClip8'], true)

  const preset = repos.layoutPresets.create({
    twitchAccountId: tw1.id,
    name: 'Facecam top right',
    kind: 'facecam_split',
    cropsJson: {
      facecam: { x: 1440, y: 0, width: 480, height: 270 },
      gameplay: { x: 420, y: 0, width: 1080, height: 1080 }
    }
  })
  const rule = repos.autopostRules.create({
    name: 'Daily Shorts',
    youtubeAccountId: shorts.id,
    twitchAccountIdsJson: [tw1.id, tw2.id],
    slotsJson: ['12:00', '18:00'],
    weekdaysJson: [1, 2, 3, 4, 5, 6, 7],
    pickOrder: 'most_viewed',
    filtersJson: { minViews: 50 },
    format: 'short',
    layoutPresetId: preset.id,
    titleTpl: '{{clip_title}} #shorts',
    descriptionTpl: 'Clipped by {{clipper}}\nWatch {{broadcaster}} live: {{twitch_url}}',
    tagsJson: ['shorts'],
    mode: 'review',
    lookaheadDays: 3,
    enabled: true
  })
  repos.autopostRules.create({
    name: 'Weekend best-of',
    youtubeAccountId: main.id,
    twitchAccountIdsJson: [tw1.id],
    slotsJson: ['20:00'],
    weekdaysJson: [6, 7],
    pickOrder: 'oldest',
    format: 'regular',
    titleTpl: 'Best of: {{clip_title}}',
    descriptionTpl: '',
    mode: 'auto',
    enabled: false
  })

  const template = repos.templates.create({
    name: 'MW4 daily',
    titleTpl: 'MW4 Day {{n}}',
    descriptionTpl: 'Day {{n}} of the MechWarrior 4 run. Live on Twitch daily.',
    tagsJson: ['mw4', 'mechwarrior']
  })
  repos.templates.create({ name: 'Clip of the week', titleTpl: 'Clip of the week: {{date}}' })
  const mw4 = repos.series.create({ name: 'MW4 Day N', templateId: template.id, nextNumber: 12 })

  type Path = PostEvent[]
  const upload: Path = ['start_upload', 'upload_complete']
  let video_n = 1
  const post = (
    accountId: number,
    title: string,
    offsetMs: number,
    path: Path,
    extra: Record<string, unknown> = {},
    initial: 'draft' | 'queued' | 'needs_approval' = 'queued'
  ) => {
    try {
      const row = repos.posts.create({
        accountId,
        status: initial,
        title,
        description: 'Demo post',
        visibilityMode: 'schedule',
        publishAtUtc: iso(offsetMs),
        madeForKids: false,
        categoryId: '20',
        ...extra
      })
      for (const event of path) {
        repos.posts.transition(row.id, event, {
          ...(event === 'upload_complete'
            ? { patch: { youtubeVideoId: `DRYRUN-demo${video_n++}`, uploadProgress: 1 } }
            : {}),
          ...(event === 'fail'
            ? { patch: { lastError: 'YouTube said the title is invalid (it contains < or >).' } }
            : {}),
          ...(event === 'quota_exhausted'
            ? {
                patch: {
                  lastError: 'Daily upload limit reached. Uploads resume after midnight Pacific.',
                  retryAfterUtc: iso(9 * 3600_000)
                }
              }
            : {})
        })
      }
      return row
    } catch (error) {
      logger.warn('[screenshots] could not seed a post', title, error)
      return null
    }
  }

  post(main.id, 'MW4 Day 11', 5 * 3600_000, [...upload, 'mark_scheduled'], {
    seriesId: mw4.id,
    seriesNumber: 11
  })
  post(main.id, 'MW4 Day 10', -1 * DAY, [...upload, 'mark_scheduled', 'mark_published'], {
    seriesId: mw4.id,
    seriesNumber: 10
  })
  post(main.id, 'MW4 Day {{n}}', 1 * DAY + 3 * 3600_000, [], { seriesId: mw4.id }, 'draft')
  post(main.id, 'Ranked grind, episode 47', 2 * DAY, [])
  const uploading = post(
    shorts.id,
    'he really thought he had me #shorts',
    3 * 3600_000,
    ['start_upload'],
    { source: 'twitch_clip', clipId: clipIds[4], isShort: true }
  )
  if (uploading) repos.posts.update(uploading.id, { uploadProgress: 0.42 })
  post(shorts.id, 'POV: you trust your teammate #shorts', 2 * 3600_000, upload, {
    source: 'twitch_clip',
    clipId: clipIds[6],
    isShort: true
  })
  post(shorts.id, 'chat made me do it #shorts', -3 * 3600_000, ['start_upload', 'fail'], {
    source: 'twitch_clip',
    clipId: clipIds[1],
    isShort: true
  })
  post(
    shorts.id,
    'raid boss down on the first try?? #shorts',
    1 * DAY,
    ['start_upload', 'quota_exhausted'],
    { source: 'twitch_clip', clipId: clipIds[7], isShort: true }
  )
  post(main.id, 'when the lag hits at the worst moment', -2 * 3600_000, ['publish_time_missed'])
  post(shorts.id, 'funniest fail of the week #shorts', 2 * DAY + 3600_000, ['cancel'], {
    source: 'twitch_clip',
    clipId: clipIds[8]
  })
  for (const [n, clip] of [10, 13, 16].entries()) {
    post(
      shorts.id,
      `${TITLES[clip % TITLES.length]} #shorts`,
      (n + 1) * DAY + 12 * 3600_000,
      [],
      { source: 'twitch_clip', clipId: clipIds[clip], ruleId: rule.id, isShort: true },
      'needs_approval'
    )
  }
  for (let d = 2; d < 9; d++) {
    post(main.id, `${TITLES[(d * 5) % TITLES.length]}`, d * DAY + 20 * 3600_000, [
      ...upload,
      'mark_scheduled'
    ])
  }
  post(partner.id, 'Archive upload that is waiting for a reconnect', 3 * DAY, [])

  // Early views: earlier uploads to compare with, and three posts in their first days.
  const published: Path = [...upload, 'mark_scheduled', 'mark_published']
  const snap = (
    accountId: number,
    id: string,
    ageMs: number,
    m: number,
    views: number,
    short: boolean
  ) =>
    repos.videoSnapshots.record({
      accountId,
      youtubeVideoId: id,
      publishedAtUtc: iso(-ageMs),
      isShort: short,
      milestoneHours: m,
      takenAtUtc: iso(-ageMs + m * 3600_000),
      ageHours: m,
      views,
      likes: Math.round(views / 25),
      comments: Math.round(views / 200)
    })
  for (let i = 0; i < 8; i++) {
    for (const [m, views] of [
      [3, 180],
      [24, 900]
    ] as const) {
      snap(shorts.id, `demo-peer-short-${i}`, (10 + i) * DAY, m, views + i * 20, true)
      snap(main.id, `demo-peer-video-${i}`, (10 + i) * DAY, m, Math.round(views / 3) + i * 5, false)
    }
  }
  const early = [
    {
      account: shorts.id,
      title: 'he really tried to 1v3 with a pistol #shorts',
      ageH: 26,
      m: 24,
      views: 2600,
      short: true
    },
    {
      account: shorts.id,
      title: 'warmup lobby chaos #shorts',
      ageH: 4,
      m: 3,
      views: 41,
      short: true
    },
    { account: main.id, title: 'MW4 Day 9', ageH: 13, m: 12, views: 210, short: false }
  ]
  for (const e of early) {
    const row = post(e.account, e.title, -e.ageH * 3600_000, published, { isShort: e.short })
    const videoId = row ? repos.posts.get(row.id)?.youtubeVideoId : null
    if (videoId) snap(e.account, videoId, e.ageH * 3600_000, e.m, e.views, e.short)
  }

  const day = quotaDayFor(new Date())
  for (let i = 0; i < 7; i++)
    repos.quota.record({ quotaDay: day, bucket: 'upload', method: 'videos.insert', cost: 1 })
  for (let i = 0; i < 24; i++)
    repos.quota.record({ quotaDay: day, bucket: 'units', method: 'thumbnails.set', cost: 50 })
}

// ---------------------------------------------------------------------------------------
// Capturing
// ---------------------------------------------------------------------------------------

const PAGES = [
  'Queue',
  'Calendar',
  'Analytics',
  'Clips',
  'Editor',
  'Autopost',
  'Channels',
  'Templates',
  'Settings'
]

export async function captureScreens(
  window: BrowserWindow,
  dir: string,
  seed: () => Promise<void>
): Promise<void> {
  const out = join(dir, 'shots')
  mkdirSync(out, { recursive: true })
  const wc = window.webContents
  // macOS treats a window behind other apps as hidden and Chromium stops painting it, so
  // captures came out one step behind. Keep it painting while we take screenshots.
  wc.setBackgroundThrottling(false)
  let n = 0

  const js = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const settle = (ms = 900) => sleep(ms)
  const shot = async (name: string) => {
    // Make sure the capture shows the current state, not the last frame drawn in the
    // background: ask for a fresh paint and give it a moment.
    wc.invalidate()
    await settle(350)
    // capturePage can fail while the compositor is busy (after a reload); try a few times.
    let image: Electron.NativeImage | null = null
    for (let attempt = 0; !image; attempt++) {
      try {
        image = await window.capturePage()
      } catch (error) {
        if (attempt >= 4) throw error
        await settle(1000)
      }
    }
    const size = image.getSize()
    const small = image.resize({ width: Math.round(size.width / 2) })
    n += 1
    writeFileSync(join(out, `${String(n).padStart(2, '0')}-${name}.png`), small.toPNG())
  }
  const go = async (label: string) => {
    await js(
      `[...document.querySelectorAll('nav[aria-label="Main"] button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})?.click()`
    )
    await settle()
  }
  const click = async (text: string) => {
    const found = await js<boolean>(`(() => {
      const el = [...document.querySelectorAll('button, a, [role="tab"], [role="menuitem"], tr, [role="row"]')]
        .find(e => e.textContent.trim() === ${JSON.stringify(text)} || e.getAttribute('aria-label') === ${JSON.stringify(text)})
      el?.click(); return Boolean(el)
    })()`)
    if (!found) logger.warn('[screenshots] nothing to click:', text)
    await settle()
    return found
  }
  const mouseClick = async (selector: string) => {
    const at = await js<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null
      const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    if (!at) {
      logger.warn('[screenshots] nothing to click:', selector)
      return false
    }
    wc.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
    await settle()
    return true
  }
  const key = async (keyCode: string, ms = 300) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    if (keyCode.length === 1) wc.sendInputEvent({ type: 'char', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await settle(ms)
  }
  const escape = async () => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await settle(500)
  }
  const scroll = async (fraction: number) => {
    await js(
      `(() => { const el = document.querySelector('main .overflow-auto'); if (el) el.scrollTop = (el.scrollHeight - el.clientHeight) * ${fraction} })()`
    )
    await settle(400)
  }
  const tall = async (name: string) => {
    await scroll(0)
    await shot(`${name}-top`)
    const more = await js<boolean>(
      `(() => { const el = document.querySelector('main .overflow-auto'); return !!el && el.scrollHeight > el.clientHeight + 40 })()`
    )
    if (more) {
      await scroll(0.5)
      await shot(`${name}-middle`)
      await scroll(1)
      await shot(`${name}-bottom`)
      await scroll(0)
    }
  }

  window.setSize(1280, 820)
  await settle(2500)

  // 1. Empty: a new install (Google client file imported, nothing else).
  for (const page of PAGES) {
    await go(page)
    await shot(`empty-${page.toLowerCase()}`)
  }
  await go('Queue')
  emitToRenderer('ui:newPost', undefined)
  await settle()
  await shot('empty-new-post')
  await escape()

  // 2. With demo data.
  logger.info('[screenshots] seeding demo data')
  await seed()
  logger.info('[screenshots] seeded; reloading')
  window.show()
  window.focus()
  const loaded = new Promise<void>((resolve) => wc.once('did-finish-load', () => resolve()))
  wc.reload()
  await loaded
  await settle(2500)
  for (const page of PAGES) {
    await go(page)
    await tall(`data-${page.toLowerCase()}`)
  }

  await go('Analytics')
  if (await click('Insights')) {
    await tall('data-insights')
    // The posting-time heatmap on its own.
    if (
      await js<boolean>(
        `(() => { const el = document.querySelector('[data-heatmap]'); el?.scrollIntoView({ block: 'start' }); return !!el })()`
      )
    ) {
      await settle(400)
      await shot('data-insights-heatmap')
    }
  }

  await go('Queue')
  emitToRenderer('ui:newPost', undefined)
  await settle()
  await shot('data-new-post')
  await click('From clip library…')
  await shot('data-clip-library')
  await escape()
  await escape()

  await go('Autopost')
  if (await click('New rule')) {
    await shot('data-new-rule')
    await escape()
  }

  if (await mouseClick('[aria-label="More for Daily Shorts"]')) {
    await shot('data-rule-menu')
    if (await click('Duplicate…')) {
      await shot('data-rule-duplicate')
      await escape()
    }
  }

  await go('Templates')
  if (await click('New template')) {
    await shot('data-new-template')
    await escape()
  }

  // The video editor on a demo clip: one piece, two pieces, 16:9, and a finished render.
  await go('Editor')
  if (await click('Open a clip…')) {
    await mouseClick('[role="dialog"] .grid button')
    await settle(2500)
    await shot('data-editor')
    if ((await mouseClick('[aria-label="Add a piece"]')) && (await click('Clip from your bank…'))) {
      await mouseClick('[role="dialog"] .grid button')
      await settle(2500)
      await shot('data-editor-two-pieces')
      // Playback across the join: from 2 s, play for about 1.5 s (into the second piece).
      await key('Home')
      await key('l')
      await key('l')
      await key('Space', 1500)
      await shot('data-editor-playing')
      await key('Space')
      // Split at the playhead with S.
      await key('s')
      await shot('data-editor-split')
      // A sticker (the animated GIF), a logo watermark and a channel-name watermark.
      if ((await mouseClick('[aria-label="Add a piece"]')) && (await click('Sticker or image…'))) {
        await settle(800)
        await shot('data-editor-library')
        await mouseClick('[role="dialog"] .grid > div:first-child button')
        await settle(1200)
        await shot('data-editor-sticker')
      }
      if ((await mouseClick('[aria-label="Add a piece"]')) && (await click('Logo watermark…'))) {
        await settle(800)
        await mouseClick('[role="dialog"] .grid > div:last-child button')
        await settle(1200)
      }
      if (await mouseClick('[aria-label="Add a piece"]')) {
        await click('Channel name watermark')
        await settle(800)
        await shot('data-editor-watermarks')
      }
      // Auto captions: the model download panel, or (with a model) captions on the video.
      if (await click('Captions')) {
        await settle(800)
        if (await click('Make captions')) await settle(8000)
        await key('Home')
        await key('l')
        await shot('data-editor-captions')
        await click('Captions')
      }
      // A text at the playhead (T), without animation so the preview and render line up.
      await key('t', 600)
      await click('None')
      await shot('data-editor-text')
      await click('Guides')
      await shot('data-editor-guides')
      await click('Guides')
      await key('Escape')
    }
    if (await click('16:9')) {
      await settle(1500)
      await shot('data-editor-horizontal')
      // Zoom to 150% with the Frame panel's first slider (React listens for "input").
      await js(`(() => {
        const el = document.querySelector('aside input[type="range"]'); if (!el) return
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '150')
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await settle(800)
      await shot('data-editor-zoom')
      await click('9:16')
    }
    if (await click('Render now')) {
      await settle(6000)
      await shot('data-editor-rendered')
      await escape()
    }
    // Post… opens the post editor with the edit; Edit video… opens the editor over it.
    if (await click('Post…')) {
      await settle(2000)
      await shot('data-editor-post')
      if (await click('Edit video…')) {
        await settle(2500)
        await shot('data-editor-post-overlay')
        await click('Cancel editing')
      }
      await escape()
    }
    // Closing the editor shows the saved projects.
    await go('Editor')
    await click('Close the editor')
    await settle(1500)
    await shot('data-editor-projects')
  }
  // The clip viewer: both versions (vertical, then switched to horizontal), only the
  // vertical file, only the horizontal file, and a clip that failed to download.
  await go('Clips')
  // The page opens oldest first; switch the sort (the first select) to Newest first.
  await mouseClick('main [role="combobox"]')
  await key('Down')
  await key('Return', 800)
  // Newest first and DemoClip3 is hidden: cards 0, 1, 2 and 4 are DemoClip0, 1, 2 and 5.
  const openCard = async (index: number) => {
    await js(`document.querySelectorAll('main p[title]')[${index}]?.click()`)
    await settle(1200)
  }
  for (const [index, name] of [
    [0, 'clip-viewer-both'],
    [1, 'clip-viewer-portrait-only'],
    [2, 'clip-viewer-landscape-only'],
    [4, 'clip-viewer-none']
  ] as const) {
    await openCard(index)
    await shot(name)
    if (index === 0) {
      await click('Horizontal')
      await settle(600)
      await shot('clip-viewer-both-horizontal')
    }
    await escape()
  }
  // Clips page: select two clips and join them in a new edit.
  await mouseClick('[aria-label="Select clip"]')
  await mouseClick('[aria-label="Select clip"]')
  if (await click('Edit together…')) {
    await settle(3000)
    await shot('data-editor-together')
    await click('Close the editor')
  }

  // 3. The smallest window the app allows.
  window.setSize(960, 600)
  await settle(800)
  for (const page of ['Queue', 'Clips', 'Calendar', 'Settings']) {
    await go(page)
    await shot(`small-${page.toLowerCase()}`)
  }
  logger.info(`[screenshots] saved ${n} screenshots to ${out}`)
}

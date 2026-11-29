import { statSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import type { OAuth2Client } from 'google-auth-library'
import { emitToRenderer } from '../appWindow'
import { databasePath, getRepos, schemaVersion } from '../db'
import { createClientConfigStore } from '../google/clientConfig'
import type { YouTubeApi } from '../google/youtube'
import {
  demoAnalyticsApi,
  demoInsightsAnalyticsApi,
  demoInsightsYouTube,
  demoVideoTitles
} from '../screenshots'
import { logger } from '../logger'
import { createMediaAccess, type MediaAccess } from '../media/access'
import { probeImage, probeVideo } from '../media/ffprobe'
import { CAPTION_MODEL, downloadModel, transcribe } from '../media/whisper'
import { notify } from '../notify'
import { secrets } from '../secrets'
import { isSafeExternalUrl } from '../security'
import {
  filmstripFrames,
  grabFrame,
  makeFilmstrip,
  makeWaveform,
  renderEdit,
  renderVertical
} from '../media/ffmpeg'
import { editorAssetsDir, resourcePath } from '../paths'
import { type AnalyticsService, createAnalyticsService } from './analytics'
import { createAutopostService, type AutopostService } from './autopost'
import { createClipsService, type ClipsService } from './clips'
import { createEditorService, type EditorService } from './editor'
import { createInsightsService, type InsightsService } from './insights'
import { createLayoutsService, type LayoutsService } from './layouts'
import { type BackupService, createBackupService } from './backup'
import { createHealthService, type HealthService } from './health'
import { createStatusService, type StatusService } from './status'
import { createTemplatesService, type TemplatesService } from './templates'
import { createPostsService, type PostsService } from './posts'
import { createTwitchAccountsService, type TwitchAccountsService } from './twitchAccounts'
import { createYouTubeAccountsService, type YouTubeAccountsService } from './youtubeAccounts'

let youtubeAccounts: YouTubeAccountsService | null = null
let posts: PostsService | null = null
let mediaAccess: MediaAccess | null = null
let kickHook: (() => void) | null = null
let twitchAccounts: TwitchAccountsService | null = null
let clips: ClipsService | null = null
let pausedProbe: (() => boolean) | null = null
let syncingProbe: ((accountId: number) => boolean) | null = null
let autopost: AutopostService | null = null
let layouts: LayoutsService | null = null
let templates: TemplatesService | null = null
let status: StatusService | null = null
let health: HealthService | null = null
let backup: BackupService | null = null
let analytics: AnalyticsService | null = null
let insights: InsightsService | null = null
let editor: EditorService | null = null

/** Lets the Twitch view show "syncing…" without importing the job runner. */
export function setSyncingProbe(fn: (accountId: number) => boolean): void {
  syncingProbe = fn
}

/** Lets the Health snapshot say whether jobs are paused without importing the job runner. */
export function setPausedProbe(fn: () => boolean): void {
  pausedProbe = fn
}

/** Lets services poke the job runner without importing it (avoids an import cycle). */
export function setKickJobs(fn: () => void): void {
  kickHook = fn
}

/** Creates the app's services. Call once, after initDatabase(). */
export function initServices(): void {
  const repos = getRepos()
  const demo = !app.isPackaged && Boolean(process.env['CHANNELDECK_SCREENSHOTS'])

  mediaAccess = createMediaAccess({
    // The clip bank (and renders inside it) is always previewable.
    roots: () => {
      const clipsRoot = repos.settings.getKey('clipsRoot')
      return [clipsRoot, join(clipsRoot, '_renders'), editorCacheDir(), editorAssetsDir()]
    },
    isReferenced: (path) => repos.posts.referencesFile(path)
  })

  youtubeAccounts = createYouTubeAccountsService({
    repos,
    secrets,
    clientConfig: createClientConfigStore(app.getPath('userData')),
    openExternal: async (url) => {
      if (!isSafeExternalUrl(url)) throw new Error('Refusing to open a non-https sign-in URL')
      await shell.openExternal(url)
    },
    notify,
    emitChanged: () => emitToRenderer('accounts:changed', undefined),
    logger
  })

  posts = createPostsService({
    repos,
    probe: probeVideo,
    media: mediaAccess,
    emitChanged: () => emitToRenderer('posts:changed', undefined),
    kickJobs: () => kickHook?.(),
    withApi: (accountId, fn) => getYouTubeAccounts().withApi(accountId, fn),
    renderVertical: ({ spec, video, output }) => renderVertical({ spec, video, output })
  })

  twitchAccounts = createTwitchAccountsService({
    repos,
    secrets,
    openExternal: async (url) => {
      if (!isSafeExternalUrl(url)) throw new Error('Refusing to open a non-https sign-in URL')
      await shell.openExternal(url)
    },
    notify,
    emitChanged: () => emitToRenderer('twitch:changed', undefined),
    emitDeviceCode: (info) => emitToRenderer('twitch:deviceCode', info),
    kickJobs: () => kickHook?.(),
    logger,
    isSyncing: (id) => syncingProbe?.(id) ?? false
  })

  clips = createClipsService({
    repos,
    media: mediaAccess,
    probe: probeVideo,
    emitChanged: () => emitToRenderer('twitch:changed', undefined),
    emitPostsChanged: () => emitToRenderer('posts:changed', undefined),
    kickJobs: () => kickHook?.()
  })

  autopost = createAutopostService({
    repos,
    probe: probeVideo,
    media: mediaAccess,
    notify,
    emitPostsChanged: () => emitToRenderer('posts:changed', undefined),
    kickJobs: () => kickHook?.(),
    logger
  })

  status = createStatusService({ repos })
  health = createHealthService({
    repos,
    environment: () => {
      let dbFileBytes: number | null = null
      try {
        dbFileBytes = statSync(databasePath()).size
      } catch {
        // unreadable: the tile says so
      }
      return {
        app: {
          version: app.getVersion(),
          electron: process.versions.electron,
          platform: process.platform
        },
        schemaVersion: schemaVersion(),
        dbFileBytes,
        jobsPaused: pausedProbe?.() ?? false
      }
    }
  })
  backup = createBackupService({ repos })
  analytics = demo
    ? createAnalyticsService({
        // Screenshot mode: made-up numbers, no Google calls.
        repos,
        withAuth: (_id, fn) => fn({} as OAuth2Client),
        withApi: (_id, fn) =>
          fn({ videoTitles: async (ids: string[]) => demoVideoTitles(ids) } as YouTubeApi),
        createApi: demoAnalyticsApi,
        logger
      })
    : createAnalyticsService({
        repos,
        withAuth: (accountId, fn) => getYouTubeAccounts().withAuth(accountId, fn),
        withApi: (accountId, fn) => getYouTubeAccounts().withApi(accountId, fn),
        logger
      })
  insights = demo
    ? createInsightsService({
        repos,
        withAuth: (_id, fn) => fn({} as OAuth2Client),
        withApi: (id, fn) => fn(demoInsightsYouTube(repos.accounts.require(id).channelId)),
        createApi: demoInsightsAnalyticsApi,
        logger
      })
    : createInsightsService({
        repos,
        withAuth: (accountId, fn) => getYouTubeAccounts().withAuth(accountId, fn),
        withApi: (accountId, fn) => getYouTubeAccounts().withApi(accountId, fn),
        logger
      })

  templates = createTemplatesService({
    repos,
    emitChanged: () => emitToRenderer('templates:changed', undefined)
  })

  editor = createEditorService({
    repos,
    media: mediaAccess,
    probe: probeVideo,
    cacheDir: editorCacheDir(),
    fontsDir: resourcePath('fonts'),
    assetsDir: editorAssetsDir(),
    makeFilmstrip,
    filmstripFrames,
    makeWaveform,
    renderEdit,
    emitProgress: (fraction) => emitToRenderer('editor:renderProgress', { fraction }),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    grabFrame,
    chooseSavePath: async (defaultName) => {
      const options = {
        defaultPath: join(app.getPath('videos'), defaultName),
        filters: [{ name: 'Video', extensions: ['mp4'] }]
      }
      const window = BrowserWindow.getFocusedWindow()
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
      return result.canceled || !result.filePath ? null : result.filePath
    },
    chooseImages: async () => {
      const options: Electron.OpenDialogOptions = {
        title: 'Add stickers or a logo',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      }
      const window = BrowserWindow.getFocusedWindow()
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
      return result.canceled ? [] : result.filePaths
    },
    probeImage,
    modelPath: join(app.getPath('userData'), 'models', CAPTION_MODEL.name),
    modelSizeBytes: CAPTION_MODEL.sizeBytes,
    downloadModel,
    transcribe,
    emitModelProgress: (fraction) => emitToRenderer('editor:modelProgress', { fraction }),
    emitCaptionProgress: (progress) => emitToRenderer('editor:captionProgress', progress)
  })

  layouts = createLayoutsService({
    repos,
    media: mediaAccess,
    probe: probeVideo,
    grabFrame,
    renderTest: ({ sourcePath, kind, crops, video, output, maxSeconds }) =>
      renderVertical({
        spec: { sourcePath, kind, crops },
        video,
        output,
        maxSeconds
      })
  })
}

/** Filmstrips and waveforms for the editor's timeline (rebuilt if deleted). */
function editorCacheDir(): string {
  return join(app.getPath('userData'), 'editor-cache')
}

export function getEditor(): EditorService {
  if (!editor) throw new Error('Services not initialized')
  return editor
}

export function getAnalytics(): AnalyticsService {
  if (!analytics) throw new Error('Services not initialized')
  return analytics
}

export function getInsights(): InsightsService {
  if (!insights) throw new Error('Services not initialized')
  return insights
}

export function getBackup(): BackupService {
  if (!backup) throw new Error('Services not initialized')
  return backup
}

export function getStatus(): StatusService {
  if (!status) throw new Error('Services not initialized')
  return status
}

export function getHealth(): HealthService {
  if (!health) throw new Error('Services not initialized')
  return health
}

export function getTemplates(): TemplatesService {
  if (!templates) throw new Error('Services not initialized')
  return templates
}

export function getAutopost(): AutopostService {
  if (!autopost) throw new Error('Services not initialized')
  return autopost
}

export function getLayouts(): LayoutsService {
  if (!layouts) throw new Error('Services not initialized')
  return layouts
}

export function getTwitchAccounts(): TwitchAccountsService {
  if (!twitchAccounts) throw new Error('Services not initialized')
  return twitchAccounts
}

export function getClips(): ClipsService {
  if (!clips) throw new Error('Services not initialized')
  return clips
}

export function getYouTubeAccounts(): YouTubeAccountsService {
  if (!youtubeAccounts) throw new Error('Services not initialized')
  return youtubeAccounts
}

export function getPosts(): PostsService {
  if (!posts) throw new Error('Services not initialized')
  return posts
}

export function getMediaAccess(): MediaAccess {
  if (!mediaAccess) throw new Error('Services not initialized')
  return mediaAccess
}

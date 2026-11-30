import { powerMonitor, powerSaveBlocker } from 'electron'
import { fillEditText, isEditSpec } from '@shared/schemas/edit'
import { emitToRenderer } from '../appWindow'
import { getRepos } from '../db'
import { logger } from '../logger'
import { notify } from '../notify'
import { editorAssetsDir, resourcePath } from '../paths'
import { createPowerGuard } from '../power'
import { renderEdit, renderVertical } from '../media/ffmpeg'
import { probeVideo } from '../media/ffprobe'
import {
  getAutopost,
  getEditor,
  getTwitchAccounts,
  getYouTubeAccounts,
  setPausedProbe,
  setSyncingProbe
} from '../services'
import { editTemplateValues } from '../services/editValues'
import { createClipDownloadJob } from './clipDownload'
import { createClipSyncJob } from './clipSync'
import { createCleanupJob } from './cleanup'
import { createEarlyViewsJob } from './earlyViews'
import { createPlannerJob } from './planner'
import { createJobRunner, type JobRunner } from './runner'
import { createStatusSyncJob, type StatusSyncJob, type SyncSummary } from './statusSync'
import { createUploadJob, type UploadJob } from './upload'

let runner: JobRunner | null = null
let uploadJob: UploadJob | null = null
let statusSync: StatusSyncJob | null = null

/** Starts the job runner: ticks every 30 s, now, and whenever the Mac wakes up. */
export function startJobs(): void {
  if (runner) return
  const repos = getRepos()
  const accounts = getYouTubeAccounts()

  runner = createJobRunner({ power: createPowerGuard(powerSaveBlocker), logger })

  uploadJob = createUploadJob({
    repos,
    withApi: (accountId, fn) => accounts.withApi(accountId, fn),
    notify,
    emitChanged: () => emitToRenderer('posts:changed', undefined),
    emitProgress: (postId, sentBytes, totalBytes) =>
      emitToRenderer('posts:progress', { postId, sentBytes, totalBytes }),
    logger,
    // Edits, and autoposts without a portrait file: render just before uploading.
    renderVideo: async (post, signal) => {
      const spec = post.renderJson
      if (!spec || !post.filePath) throw new Error('Nothing to render')
      if (isEditSpec(spec)) {
        const sources = await Promise.all(spec.segments.map((s) => probeVideo(s.sourcePath)))
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
        let edit = fillEditText(spec, editTemplateValues(getRepos(), spec, zone))
        // Autoposts with a captions style get their words made here, from each clip's speech.
        if (edit.captions?.enabled) {
          const have = new Set(edit.captions.sources.map((c) => c.sourcePath))
          const missing = [...new Set(edit.segments.map((s) => s.sourcePath))].filter(
            (p) => !have.has(p)
          )
          if (missing.length > 0) {
            const made = await getEditor().makeCaptions(missing)
            edit = {
              ...edit,
              captions: { ...edit.captions, sources: [...edit.captions.sources, ...made] }
            }
          }
        }
        await renderEdit({
          spec: edit,
          sources,
          output: post.filePath,
          fontsDir: resourcePath('fonts'),
          assetsDir: editorAssetsDir(),
          signal
        })
      } else {
        const source = await probeVideo(spec.sourcePath)
        await renderVertical({ spec, video: source, output: post.filePath, signal })
      }
      return probeVideo(post.filePath)
    }
  })
  // A quit mid-upload leaves posts "uploading": put them back so they restart cleanly.
  uploadJob.recoverInterrupted()
  runner.register(uploadJob)

  // Processing → Scheduled → Published, plus rejected/failed/deleted videos.
  statusSync = createStatusSyncJob({
    repos,
    withApi: (accountId, fn) => accounts.withApi(accountId, fn),
    notify,
    emitChanged: () => emitToRenderer('posts:changed', undefined),
    logger
  })
  runner.register(statusSync)
  // Each new upload's views at 1 h, 3 h, … 7 days (the Queue's "Taking off" / "Slow start").
  runner.register(
    createEarlyViewsJob({
      repos,
      withApi: (accountId, fn) => accounts.withApi(accountId, fn),
      emitChanged: () => emitToRenderer('posts:changed', undefined),
      logger
    })
  )

  // Twitch clip bank: backfill + daily sync, then downloads.
  const twitch = getTwitchAccounts()
  const clipSync = createClipSyncJob({
    repos,
    helixFor: (id, signal) => twitch.helixFor(id, signal),
    forceSync: twitch.forceSync,
    notify,
    emitChanged: () => emitToRenderer('twitch:changed', undefined),
    logger
  })
  setSyncingProbe((id) => clipSync.syncingNow().has(id))
  setPausedProbe(jobsPaused)
  // Autoposting: fills each rule's empty slots with clips from the bank.
  runner.register(createPlannerJob({ autopost: getAutopost() }))
  // "Delete local files N days after posting" (off unless set in Settings).
  runner.register(
    createCleanupJob({
      repos,
      emitChanged: () => emitToRenderer('twitch:changed', undefined),
      logger
    })
  )
  runner.register(clipSync)
  runner.register(
    createClipDownloadJob({
      repos,
      helixFor: (id, signal) => twitch.helixFor(id, signal),
      verifyVideo: probeVideo,
      emitChanged: () => emitToRenderer('twitch:changed', undefined),
      logger
    })
  )
  // A clip left "downloading" by a quit goes back to the queue.
  for (const account of repos.twitchAccounts.list()) {
    for (const clip of repos.clips.search({
      twitchAccountId: account.id,
      sort: 'oldest',
      includeHidden: true,
      limit: 100_000,
      offset: 0
    }).items) {
      if (clip.downloadStatus === 'downloading')
        repos.clips.setDownload(clip.id, { downloadStatus: 'pending' })
    }
  }

  powerMonitor.on('resume', () => {
    logger.info('[jobs] Mac woke up; checking for work')
    runner?.kick()
  })

  runner.start()
  logger.info('[jobs] runner started')
}

/** Pause/resume new work (tray menu). Running work finishes; not saved across restarts. */
export function setJobsPaused(paused: boolean): void {
  runner?.setPaused(paused)
}

export function jobsPaused(): boolean {
  return runner?.isPaused() ?? false
}

export function kickJobs(): void {
  runner?.kick()
}

export async function syncStatusNow(): Promise<SyncSummary> {
  if (!statusSync) throw new Error('Jobs not started')
  return statusSync.syncNow()
}

export function uploadsPausedUntil(): Date | null {
  return uploadJob?.pausedUntil() ?? null
}

export async function stopJobs(): Promise<void> {
  await runner?.stop()
  runner = null
}

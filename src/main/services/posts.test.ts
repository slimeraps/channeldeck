import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PostInput } from '@shared/schemas/post'
import {
  createTestDb,
  seedAccount,
  seedClip,
  seedTwitchAccount,
  type TestDb
} from '../../../tests/helpers/db'
import { UserFacingError } from '../errors'
import { createMediaAccess } from '../media/access'
import type { ProbeResult } from '../media/ffprobe'
import { createPostsService, type PostsService } from './posts'

let t: TestDb
let dir: string
let service: PostsService
let emitChanged: ReturnType<typeof vi.fn<() => void>>
let accountId: number
let video: string

function fakeProbe(shape: Partial<ProbeResult> = {}) {
  return async (path: string): Promise<ProbeResult> => {
    if (path.includes('missing')) throw new UserFacingError(`File missing: ${path}`)
    return {
      path,
      fileName: path.split('/').pop() ?? path,
      sizeBytes: 5_000_000,
      mtimeMs: 1_700_000_000_000,
      durationSec: 42,
      width: 1080,
      height: 1920,
      videoCodec: 'h264',
      aspectRatio: '9:16',
      isShort: true,
      isLong: false,
      ...shape
    }
  }
}

function input(overrides: Partial<PostInput> = {}): PostInput {
  return {
    accountId,
    filePath: video,
    title: 'MW4 Day 9',
    description: 'Day 9',
    tags: ['mw4', ' MW4 ', 'mechwarrior'],
    categoryId: '20',
    playlistId: null,
    thumbnailPath: null,
    madeForKids: false,
    notifySubscribers: true,
    license: 'youtube',
    embeddable: true,
    defaultLanguage: ' en ',
    defaultAudioLanguage: null,
    syntheticMedia: false,
    visibilityMode: 'schedule',
    publishAtUtc: '2026-11-14T17:00:00.000Z',
    missedPolicy: 'ask',
    ...overrides
  }
}

beforeEach(() => {
  t = createTestDb()
  dir = mkdtempSync(join(tmpdir(), 'cd-posts-'))
  video = join(dir, 'day9.mp4')
  writeFileSync(video, 'fake video bytes')
  accountId = seedAccount(t.repos).id
  emitChanged = vi.fn()
  service = createPostsService({
    repos: t.repos,
    probe: fakeProbe(),
    media: createMediaAccess({
      roots: () => [],
      isReferenced: (p) => t.repos.posts.referencesFile(p)
    }),
    emitChanged,
    clock: t.clock
  })
})

afterEach(() => {
  t.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('saving posts', () => {
  it('queues a complete post with probed video facts and an upload time 24h before publish', async () => {
    const item = await service.save({ input: input(), mode: 'queue' })
    expect(item).toMatchObject({
      status: 'queued',
      title: 'MW4 Day 9',
      isShort: true,
      durationSec: 42
    })
    expect(item.videoPreviewUrl).toMatch(/^cdmedia:\/\/file\//)

    const row = t.repos.posts.require(item.id)
    expect(row.tagsJson).toEqual(['mw4', 'mechwarrior']) // normalized
    expect(row.defaultLanguage).toBe('en')
    expect(row.fileSize).toBe(5_000_000)
    expect(row.width).toBe(1080)
    expect(row.uploadAfterUtc).toBe('2026-11-13T17:00:00.000Z')
    expect(emitChanged).toHaveBeenCalled()
  })

  it('never sets an upload time in the past', async () => {
    // Publish in 2h with a 24h lead → upload right away.
    const item = await service.save({
      input: input({ publishAtUtc: '2026-11-12T14:00:00.000Z' }),
      mode: 'queue'
    })
    expect(t.repos.posts.require(item.id).uploadAfterUtc).toBe('2026-11-12T12:00:00.000Z')
  })

  it('uploads "now" posts right away and drops any stray publish time', async () => {
    const item = await service.save({
      input: input({ visibilityMode: 'unlisted', publishAtUtc: '2026-11-20T00:00:00.000Z' }),
      mode: 'queue'
    })
    const row = t.repos.posts.require(item.id)
    expect(row.publishAtUtc).toBeNull()
    expect(row.uploadAfterUtc).toBe('2026-11-12T12:00:00.000Z')
  })

  it('refuses to queue an incomplete post but saves it as a draft', async () => {
    const incomplete = input({ title: '', categoryId: null, madeForKids: null, filePath: null })
    await expect(service.save({ input: incomplete, mode: 'queue' })).rejects.toThrow(/Add a title/)
    const draft = await service.save({ input: incomplete, mode: 'draft' })
    expect(draft.status).toBe('draft')
    expect(t.repos.posts.require(draft.id).madeForKids).toBeNull()
  })

  it('rejects a past publish time when queueing', async () => {
    await expect(
      service.save({ input: input({ publishAtUtc: '2026-11-12T11:00:00.000Z' }), mode: 'queue' })
    ).rejects.toThrow(/in the past/)
  })

  it('keeps a draft whose file went missing, but will not queue it', async () => {
    const missing = join(dir, 'missing.mp4')
    await expect(
      service.save({ input: input({ filePath: missing }), mode: 'queue' })
    ).rejects.toThrow(/File missing/)
    const draft = await service.save({ input: input({ filePath: missing }), mode: 'draft' })
    expect(draft.fileMissing).toBe(true)
  })

  it('moves an edited post between draft and queued', async () => {
    const draft = await service.save({ input: input(), mode: 'draft' })
    const queued = await service.save({
      id: draft.id,
      input: input({ title: 'Day 9!' }),
      mode: 'queue'
    })
    expect(queued).toMatchObject({ status: 'queued', title: 'Day 9!' })
    const back = await service.save({ id: draft.id, input: input(), mode: 'draft' })
    expect(back.status).toBe('draft')
    const log = t.repos.eventLog
      .recent({ postId: draft.id, kind: 'post.status' })
      .map((e) => e.message)
    expect(log).toEqual(['queued → draft (to_draft): saved as draft', 'draft → queued (enqueue)'])
  })

  it('leaves the old fields and status untouched when the status change fails', async () => {
    const draft = await service.save({ input: input(), mode: 'draft' })
    // Make the database itself reject draft → queued, after the new fields would be written.
    t.sqlite.exec(`
      CREATE TRIGGER block_queued BEFORE UPDATE OF status ON posts
      WHEN NEW.status = 'queued'
      BEGIN SELECT RAISE(ABORT, 'blocked for test'); END`)

    await expect(
      service.save({ id: draft.id, input: input({ title: 'Edited title' }), mode: 'queue' })
    ).rejects.toThrow()

    const row = t.repos.posts.require(draft.id)
    expect(row.status).toBe('draft')
    expect(row.title).toBe('MW4 Day 9')
    expect(row.uploadAfterUtc).toBeNull()
  })

  it('refuses a removed channel', async () => {
    t.repos.accounts.archive(accountId)
    await expect(service.save({ input: input(), mode: 'draft' })).rejects.toThrow(
      /no longer connected/
    )
  })

  it('checks thumbnails: JPG/PNG up to 2 MB', async () => {
    const big = join(dir, 'big.png')
    writeFileSync(big, Buffer.alloc(2 * 1024 * 1024 + 1))
    await expect(
      service.save({ input: input({ thumbnailPath: big }), mode: 'queue' })
    ).rejects.toThrow(/2 MB or smaller/)
    const ok = join(dir, 'thumb.jpg')
    writeFileSync(ok, Buffer.alloc(1000))
    const item = await service.save({ input: input({ thumbnailPath: ok }), mode: 'queue' })
    expect(item.thumbnailPreviewUrl).toMatch(/^cdmedia:/)
    await expect(service.inspectThumbnail(join(dir, 'x.gif'))).rejects.toThrow(/JPG or PNG/)
  })
})

describe('reading posts back', () => {
  it('returns the editor input and media for a saved post (persists across restarts)', async () => {
    const saved = await service.save({ input: input(), mode: 'queue' })
    // A brand-new service over the same database = the app after a restart.
    const fresh = createPostsService({
      repos: t.repos,
      probe: fakeProbe(),
      media: createMediaAccess({ roots: () => [], isReferenced: () => false }),
      emitChanged: vi.fn(),
      clock: t.clock
    })
    const detail = await fresh.get(saved.id)
    expect(detail.editable).toBe(true)
    expect(detail.input).toMatchObject({
      title: 'MW4 Day 9',
      tags: ['mw4', 'mechwarrior'],
      madeForKids: false
    })
    expect(detail.media?.isShort).toBe(true)
    expect(fresh.list().map((p) => p.id)).toEqual([saved.id])
  })

  it('filters the list by status', async () => {
    await service.save({ input: input(), mode: 'queue' })
    await service.save({ input: input({ title: 'draft one' }), mode: 'draft' })
    expect(service.list({ statuses: ['draft'] }).map((p) => p.title)).toEqual(['draft one'])
  })

  it('shows how an uploaded post is doing against earlier uploads', () => {
    const post = t.repos.posts.create({
      accountId,
      status: 'queued',
      title: 'Up',
      visibilityMode: 'public',
      isShort: true,
      youtubeVideoId: 'up'
    })
    const snap = (id: string, day: number, milestoneHours: number, views: number) =>
      t.repos.videoSnapshots.record({
        accountId,
        youtubeVideoId: id,
        publishedAtUtc: new Date(Date.UTC(2026, 10, day)).toISOString(),
        isShort: true,
        milestoneHours,
        takenAtUtc: new Date(Date.UTC(2026, 10, day, milestoneHours)).toISOString(),
        ageHours: milestoneHours,
        views,
        likes: 0,
        comments: 0
      })
    for (let i = 1; i <= 6; i++) snap(`old${i}`, i, 3, 100)
    snap('up', 10, 1, 30)
    snap('up', 10, 3, 260)
    const item = service.list().find((p) => p.id === post.id)
    expect(item?.earlyViews).toEqual({
      publishedAtUtc: '2026-11-10T00:00:00.000Z',
      milestoneHours: 3,
      views: 260,
      typicalViews: 100,
      peers: 6,
      ratio: 2.6,
      verdict: 'taking_off'
    })
  })
})

describe('row actions', () => {
  it('duplicates as a manual draft', async () => {
    const original = await service.save({ input: input(), mode: 'queue' })
    const copy = service.duplicate(original.id)
    expect(copy).toMatchObject({ status: 'draft', source: 'manual', title: 'MW4 Day 9' })
    expect(copy.id).not.toBe(original.id)
  })

  it('unschedules a queued post, but not a draft', async () => {
    const queued = await service.save({ input: input(), mode: 'queue' })
    expect(service.cancel(queued.id).status).toBe('canceled')
    const draft = await service.save({ input: input(), mode: 'draft' })
    expect(() => service.cancel(draft.id)).toThrow(/Delete the draft/)
    service.deleteDraft(draft.id)
    expect(t.repos.posts.get(draft.id)).toBeUndefined()
  })

  it('will not edit a post that is already on YouTube', async () => {
    const queued = await service.save({ input: input(), mode: 'queue' })
    t.repos.posts.transition(queued.id, 'start_upload')
    t.repos.posts.transition(queued.id, 'upload_complete', { patch: { youtubeVideoId: 'yt1' } })
    expect((await service.get(queued.id)).editable).toBe(false)
    await expect(service.save({ id: queued.id, input: input(), mode: 'queue' })).rejects.toThrow(
      /can't be edited/
    )
  })
})

describe('media access', () => {
  it('lets the renderer preview files referenced by posts', async () => {
    const access = createMediaAccess({
      roots: () => [],
      isReferenced: (p) => t.repos.posts.referencesFile(p)
    })
    expect(access.policy().isAllowedFile(video)).toBe(false)
    await service.save({ input: input(), mode: 'draft' })
    expect(access.policy().isAllowedFile(video)).toBe(true)
  })
})

describe('templates and series', () => {
  function makeSeries(next = 9) {
    const template = t.repos.templates.create({
      name: 'MW4 days',
      titleTpl: 'MW4 Day {{n}}',
      descriptionTpl: 'Day {{n}} on {{channel}}, {{date}}'
    })
    return t.repos.series.create({ name: 'MW4', templateId: template.id, nextNumber: next })
  }
  const seriesInput = (seriesId: number, o: Partial<PostInput> = {}) =>
    input({
      title: 'MW4 Day {{n}}',
      description: 'Day {{n}} on {{channel}}, {{date}}',
      seriesId,
      ...o
    })

  it('takes the number only when the post is queued, and fills in the variables', async () => {
    const series = makeSeries(9)
    const draft = await service.save({ input: seriesInput(series.id), mode: 'draft' })
    expect(draft.title).toBe('MW4 Day {{n}}')
    expect(t.repos.series.require(series.id).nextNumber).toBe(9) // drafts don't use numbers

    const queued = await service.save({
      id: draft.id,
      input: seriesInput(series.id),
      mode: 'queue'
    })
    expect(queued.title).toBe('MW4 Day 9')
    const row = t.repos.posts.require(draft.id)
    expect(row).toMatchObject({ seriesId: series.id, seriesNumber: 9 })
    // The test channel's title; the publish date in the Mac's zone.
    expect(row.description).toMatch(/^Day 9 on Test Channel \d+, Nov 1[34], 2026$/)
    expect(t.repos.series.require(series.id).nextNumber).toBe(10)
  })

  it('never uses a number twice: back to draft and queued again keeps it; cancel does not reuse it', async () => {
    const series = makeSeries(9)
    const first = await service.save({ input: seriesInput(series.id), mode: 'queue' })
    expect(first.title).toBe('MW4 Day 9')

    // Back to drafts and into the queue again: still 9, counter untouched.
    const asDraft = await service.save({
      id: first.id,
      input: { ...(await service.get(first.id)).input },
      mode: 'draft'
    })
    await service.save({
      id: asDraft.id,
      input: (await service.get(first.id)).input,
      mode: 'queue'
    })
    expect(t.repos.posts.require(first.id).seriesNumber).toBe(9)
    expect(t.repos.series.require(series.id).nextNumber).toBe(10)

    // Canceling doesn't hand 9 to the next post.
    service.cancel(first.id)
    const second = await service.save({ input: seriesInput(series.id), mode: 'queue' })
    expect(second.title).toBe('MW4 Day 10')
    expect(t.repos.series.require(series.id).nextNumber).toBe(11)
  })

  it('uses your edited counter', async () => {
    const series = makeSeries(9)
    t.repos.series.update(series.id, { nextNumber: 42 })
    expect((await service.save({ input: seriesInput(series.id), mode: 'queue' })).title).toBe(
      'MW4 Day 42'
    )
  })

  it('needs a series for {{n}} before queueing', async () => {
    await expect(
      service.save({ input: input({ title: 'Day {{n}}' }), mode: 'queue' })
    ).rejects.toThrow(/Pick a series/)
    // Drafts are fine.
    expect(
      (await service.save({ input: input({ title: 'Day {{n}}' }), mode: 'draft' })).title
    ).toBe('Day {{n}}')
  })

  it('fills {{date}} and {{channel}} without a series', async () => {
    const post = await service.save({
      input: input({ title: '{{channel}} highlights {{date}}' }),
      mode: 'queue'
    })
    expect(post.title).toMatch(/^Test Channel \d+ highlights Nov 1[34], 2026$/)
  })

  it('gives a post that moves to another series a new number', async () => {
    const a = makeSeries(9)
    const b = makeSeries(100)
    const post = await service.save({ input: seriesInput(a.id), mode: 'queue' })
    await service.save({
      id: post.id,
      input: seriesInput(b.id),
      mode: 'queue'
    })
    expect(t.repos.posts.require(post.id)).toMatchObject({ seriesId: b.id, seriesNumber: 100 })
  })
})

describe('calendar moves and copies', () => {
  it('moves a queued post and its upload time; a draft keeps no upload time', async () => {
    const queued = await service.save({ input: input(), mode: 'queue' })
    const moved = await service.reschedule(queued.id, '2026-11-20T18:00:00.000Z')
    expect(moved).toMatchObject({
      publishAtUtc: '2026-11-20T18:00:00.000Z',
      uploadAfterUtc: '2026-11-19T18:00:00.000Z' // 24 h lead
    })
    const draft = await service.save({ input: input(), mode: 'draft' })
    const movedDraft = await service.reschedule(draft.id, '2026-11-21T09:00:00.000Z')
    expect(movedDraft).toMatchObject({
      status: 'draft',
      publishAtUtc: '2026-11-21T09:00:00.000Z',
      uploadAfterUtc: null
    })
    await expect(service.reschedule(draft.id, '2026-11-01T09:00:00.000Z')).rejects.toThrow(/future/)
  })

  it('duplicates to another channel with that channel’s playlist, keeping a clip link', async () => {
    const other = seedAccount(t.repos, { defaultsJson: { playlistId: 'PL-other' } }).id
    const original = await service.save({
      input: input({ playlistId: 'PL-mine' }),
      mode: 'queue'
    })
    const copy = service.duplicate(original.id, other)
    expect(copy).toMatchObject({ accountId: other, status: 'draft', source: 'manual' })
    expect(t.repos.posts.require(copy.id).playlistId).toBe('PL-other')

    // A Twitch clip stays linked on the new channel, so never-twice still applies there.
    const twitchId = seedTwitchAccount(t.repos).id
    seedClip(t.repos, twitchId, 'clipX')
    const clipPost = t.repos.posts.create({
      accountId,
      status: 'draft',
      source: 'twitch_clip',
      clipId: 'clipX',
      title: 'Clip X'
    })
    const clipCopy = service.duplicate(clipPost.id, other)
    expect(t.repos.posts.require(clipCopy.id)).toMatchObject({
      source: 'twitch_clip',
      clipId: 'clipX'
    })
    expect(() => service.duplicate(clipPost.id, other)).toThrow(/already queued or posted/)
    // Same channel: a plain manual copy.
    expect(t.repos.posts.require(service.duplicate(clipPost.id).id).clipId).toBeNull()
  })
})

describe('horizontal or vertical', () => {
  let landscape: string

  beforeEach(() => {
    landscape = join(dir, 'clip_landscape.mp4')
    writeFileSync(landscape, 'horizontal bytes')
    t.repos.settings.update({ clipsRoot: dir })
  })

  function wideService(
    renderVertical: (args: { output: string }) => Promise<void> = async () => {}
  ) {
    return createPostsService({
      repos: t.repos,
      probe: async (path) => {
        const vertical = path.includes('_renders')
        return {
          path,
          fileName: path.split('/').pop() ?? path,
          sizeBytes: vertical ? 777 : 5000,
          mtimeMs: 1,
          durationSec: 30,
          width: vertical ? 1080 : 1920,
          height: vertical ? 1920 : 1080,
          videoCodec: 'h264',
          aspectRatio: vertical ? '9:16' : '16:9',
          isShort: vertical,
          isLong: false
        }
      },
      media: createMediaAccess({ roots: () => [], isReferenced: () => false }),
      emitChanged: vi.fn(),
      clock: t.clock,
      renderVertical
    })
  }

  it('keeps the horizontal file as the source and uploads a vertical render', async () => {
    const posts = wideService()
    const saved = await posts.save({
      input: input({ filePath: landscape, render: { kind: 'center_crop', presetId: null } }),
      mode: 'queue'
    })
    const row = t.repos.posts.require(saved.id)
    expect(row).toMatchObject({
      renderJson: { sourcePath: landscape, kind: 'center_crop', crops: {}, presetId: null },
      width: 1080,
      height: 1920,
      isShort: true,
      fileSize: null
    })
    expect(row.filePath).toMatch(new RegExp(`^${dir}/_renders/clip_center_crop_[0-9a-f]{8}\\.mp4$`))

    // The editor gets the horizontal source and the layout back.
    const detail = await posts.get(saved.id)
    expect(detail.input).toMatchObject({
      filePath: landscape,
      render: { kind: 'center_crop', presetId: null }
    })
    expect(detail.media?.path).toBe(landscape)
    expect(detail.rendered).toBeNull()

    // Back to horizontal: no render, the original file uploads as is.
    await posts.save({ id: saved.id, input: { ...detail.input, render: null }, mode: 'queue' })
    expect(t.repos.posts.require(saved.id)).toMatchObject({
      filePath: landscape,
      renderJson: null,
      width: 1920,
      isShort: false
    })
  })

  it('saves an edit: uploads its render, keeps its length and canvas, and gives it back whole', async () => {
    const second = join(dir, 'other.mp4')
    writeFileSync(second, 'more bytes')
    const posts = wideService()
    const edit = {
      version: 2 as const,
      canvas: 'vertical' as const,
      segments: [
        { sourcePath: landscape, clipId: null, inSec: 2, outSec: 12, layout: null, frame: null },
        { sourcePath: second, clipId: null, inSec: 0, outSec: 5, layout: null, frame: null }
      ],
      texts: [],
      volume: 1
    }
    const saved = await posts.save({
      input: input({ filePath: landscape, render: null, edit }),
      mode: 'queue'
    })
    const row = t.repos.posts.require(saved.id)
    expect(row).toMatchObject({
      renderJson: edit,
      durationSec: 15,
      width: 1080,
      height: 1920,
      isShort: true,
      fileSize: null
    })
    expect(row.filePath).toMatch(new RegExp(`^${dir}/_renders/clip_edit_[0-9a-f]{10}\\.mp4$`))
    // The sources count as the post's files (the video player may show them).
    expect(t.repos.posts.referencesFile(second)).toBe(true)
    expect(t.repos.posts.referencesFile(join(dir, 'unrelated.mp4'))).toBe(false)

    const detail = await posts.get(saved.id)
    expect(detail.input).toMatchObject({ filePath: landscape, render: null, edit })

    // A source that's gone can't be queued.
    rmSync(second)
    await expect(posts.save({ id: saved.id, input: detail.input, mode: 'queue' })).rejects.toThrow(
      `File missing: ${second} (used in the edit)`
    )
  })

  it('renders on request into the file the upload will use', async () => {
    const renderVertical = vi.fn(async ({ output }: { output: string }) => {
      mkdirSync(join(dir, '_renders'), { recursive: true })
      writeFileSync(output, 'vertical bytes')
    })
    const posts = wideService(renderVertical)
    const info = await posts.renderVertical(landscape, { kind: 'blur_fill', presetId: null })
    expect(info).toMatchObject({ width: 1080, height: 1920 })
    // Asking again reuses the render.
    await posts.renderVertical(landscape, { kind: 'blur_fill', presetId: null })
    expect(renderVertical).toHaveBeenCalledTimes(1)

    const saved = await posts.save({
      input: input({ filePath: landscape, render: { kind: 'blur_fill', presetId: null } }),
      mode: 'queue'
    })
    const row = t.repos.posts.require(saved.id)
    expect(row.filePath).toBe(info.path)
    expect(row.fileSize).toBe(777) // the real render's details
    expect((await posts.get(saved.id)).rendered?.path).toBe(info.path)
  })

  it('refuses to render something that is not a video on disk', async () => {
    await expect(
      wideService().renderVertical(join(dir, 'nope.mp4'), { kind: 'blur_fill', presetId: null })
    ).rejects.toThrow(/Pick a video/)
  })
})

describe('posting a clip', () => {
  it('links the post to the clip and keeps it from going to a channel twice', async () => {
    const twitch = seedTwitchAccount(t.repos).id
    seedClip(t.repos, twitch, 'clipA')
    const first = await service.save({ input: input({ clipId: 'clipA' }), mode: 'queue' })
    expect(t.repos.posts.require(first.id)).toMatchObject({
      source: 'twitch_clip',
      clipId: 'clipA'
    })
    expect((await service.get(first.id)).input.clipId).toBe('clipA')

    await expect(
      service.save({ input: input({ clipId: 'clipA' }), mode: 'draft' })
    ).rejects.toThrow(/already queued or posted on that channel/)
    // Another channel is fine.
    const other = seedAccount(t.repos).id
    const second = await service.save({
      input: input({ accountId: other, clipId: 'clipA' }),
      mode: 'draft'
    })
    expect(second.source).toBe('twitch_clip')

    // Switching to your own video unlinks the clip.
    await service.save({
      id: second.id,
      input: input({ accountId: other, clipId: null }),
      mode: 'draft'
    })
    expect(t.repos.posts.require(second.id)).toMatchObject({ source: 'manual', clipId: null })
  })

  it('refuses a clip that is no longer in the bank', async () => {
    await expect(service.save({ input: input({ clipId: 'gone' }), mode: 'draft' })).rejects.toThrow(
      /no longer in the clip bank/
    )
  })
})

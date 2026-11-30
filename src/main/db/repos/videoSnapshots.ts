import { and, desc, eq, inArray, lt } from 'drizzle-orm'
import { EARLY_PEERS_MAX } from '@shared/schemas/earlyViews'
import type { Db } from '../client'
import { videoSnapshots } from '../schema'

export type VideoSnapshotRow = typeof videoSnapshots.$inferSelect
export type VideoSnapshotInput = Omit<VideoSnapshotRow, 'id'>

export interface VideoSnapshotsRepo {
  /** Forgets every saved count for a channel (when it's removed). */
  deleteForAccount(accountId: number): void
  /** Saves one milestone; a second save of the same video and milestone is ignored. */
  record(row: VideoSnapshotInput): void
  /** Milestones already saved, per video. */
  savedMilestones(videoIds: readonly string[]): Map<string, Set<number>>
  /** Each video's latest saved milestone. */
  latest(videoIds: readonly string[]): Map<string, VideoSnapshotRow>
  /**
   * Views at a milestone for the channel's uploads of the same kind that went public before
   * `before`, newest first, at most EARLY_PEERS_MAX.
   */
  peerViews(args: {
    accountId: number
    isShort: boolean
    milestoneHours: number
    before: string
  }): number[]
}

const CHUNK = 500

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK))
  return out
}

export function createVideoSnapshotsRepo(db: Db): VideoSnapshotsRepo {
  function rowsFor(videoIds: readonly string[]): VideoSnapshotRow[] {
    return chunks(videoIds).flatMap((ids) =>
      db.select().from(videoSnapshots).where(inArray(videoSnapshots.youtubeVideoId, ids)).all()
    )
  }

  return {
    deleteForAccount(accountId) {
      db.delete(videoSnapshots).where(eq(videoSnapshots.accountId, accountId)).run()
    },

    record(row) {
      db.insert(videoSnapshots).values(row).onConflictDoNothing().run()
    },

    savedMilestones(videoIds) {
      const out = new Map<string, Set<number>>()
      for (const row of rowsFor(videoIds)) {
        const set = out.get(row.youtubeVideoId) ?? new Set<number>()
        set.add(row.milestoneHours)
        out.set(row.youtubeVideoId, set)
      }
      return out
    },

    latest(videoIds) {
      const out = new Map<string, VideoSnapshotRow>()
      for (const row of rowsFor(videoIds)) {
        const prev = out.get(row.youtubeVideoId)
        if (!prev || row.milestoneHours > prev.milestoneHours) out.set(row.youtubeVideoId, row)
      }
      return out
    },

    peerViews({ accountId, isShort, milestoneHours, before }) {
      return db
        .select({ views: videoSnapshots.views })
        .from(videoSnapshots)
        .where(
          and(
            eq(videoSnapshots.accountId, accountId),
            eq(videoSnapshots.isShort, isShort),
            eq(videoSnapshots.milestoneHours, milestoneHours),
            lt(videoSnapshots.publishedAtUtc, before)
          )
        )
        .orderBy(desc(videoSnapshots.publishedAtUtc))
        .limit(EARLY_PEERS_MAX)
        .all()
        .map((r) => r.views)
    }
  }
}

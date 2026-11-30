CREATE TABLE `video_snapshots` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`youtube_video_id` text NOT NULL,
	`published_at_utc` text NOT NULL,
	`is_short` integer NOT NULL,
	`milestone_hours` integer NOT NULL,
	`taken_at_utc` text NOT NULL,
	`age_hours` real NOT NULL,
	`views` integer NOT NULL,
	`likes` integer NOT NULL,
	`comments` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `video_snapshots_video_milestone_uq` ON `video_snapshots` (`youtube_video_id`,`milestone_hours`);--> statement-breakpoint
CREATE INDEX `video_snapshots_peers_idx` ON `video_snapshots` (`account_id`,`is_short`,`milestone_hours`);
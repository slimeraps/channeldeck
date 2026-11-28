# ChannelDeck — Build Plan

A personal macOS app (Electron) that banks Twitch clips on disk and schedules YouTube uploads across several channels using YouTube's native `publishAt`.

**Every phase ends with the same gate (in addition to its own acceptance criteria):**

- `npm run typecheck`, `npm run lint`, `npm test` all pass
- `npm run dev` launches the app with no console errors
- A short "test by hand" list is posted for Cody
- One git commit for the phase on its own branch (`phase-N-<slug>`), pushed, with a pull request into `main` (no secrets, no tokens, no `client_secret.json`)
- README updated: finished features ticked, changelog entry added under Unreleased (no version numbers until all phases are done)
- Stop and wait for "go"; the PR is merged into `main` once Cody approves the phase
- After the merge: check the other dev's release branch for new feature branches, summarize them, and ask Cody what to implement before the next phase

---

## Decisions made while planning (please confirm or veto)

1. **Twitch auth: Authorization Code flow with a Confidential Twitch app is the primary flow.** The current Twitch docs say public-client refresh tokens (Device Code flow) are one-time use and "become inactive after 30 days", after which the user must sign in again. Confidential-client refresh tokens don't have that 30-day limit. So: redirect `http://localhost:17563/twitch/callback`, client secret stored encrypted with `safeStorage`. Device Code flow stays as a fallback when no secret is entered, with a UI note that it needs re-auth roughly monthly.
2. **Google consent screen must be "In production".** If it's in "Testing" with External users, Google expires refresh tokens after 7 days. The README and first-run checklist will say to publish the app (unverified is fine for personal use; you click through the "unverified app" warning).
3. **Never-twice index ignores canceled posts:** `UNIQUE(clip_id, account_id) WHERE clip_id IS NOT NULL AND status <> 'canceled'`. This lets "Unschedule before upload" return a clip to the bank, as the brief asks. "Delete from YouTube" also ends in `canceled`, so the clip becomes postable again. "Keep as private" leaves the clip counted as posted.
4. **One extra post state, `needs_decision`,** for "If the publish time passes before upload finishes → Ask me". The post waits there until you pick Publish now / Reschedule / Cancel.
5. **`published` is the terminal success state for all visibility modes.** For Public now, Unlisted now and Private, it means "uploaded and processed, with its final visibility". The UI label shows the actual visibility.
6. **Default upload lead time: 24 h before `publishAt`** (`upload_after_utc = publish_at_utc − lead`). This is configurable in Settings. Manual posts with Public/Unlisted/Private upload as soon as they're queued.
7. **Tests run on Electron's own Node** (`ELECTRON_RUN_AS_NODE=1`), so `better-sqlite3` only needs one native build (the Electron ABI).
8. **Local video/thumbnail preview uses a custom `cdmedia://` protocol.** It is registered in main and serves only files under the clip folder, the render folder, or a path referenced by a post. The renderer never gets `file://` access.
9. **Time library: Luxon** for IANA time zones and DST-safe slot math. All stored times are UTC ISO-8601 strings ending in `Z`.
10. **API mocking: msw** (intercepts both `fetch` used by the Twitch client and gaxios used by `googleapis`).
11. **Vertical renders** go to `<clipsRoot>/_renders/<clip_id>_<preset_id>.mp4`. They're kept until the post is published, then cleaned up by the same "delete N days after posting" setting.

---

## Phase 0 — Scaffold

- [x] `git init`, `.gitignore` (node_modules, out, dist, `client_secret*.json`, `*.db`, `.env*`), public GitHub repo `slimeraps/channeldeck` (done before Phase 0)
- [x] electron-vite + React + TypeScript (strict), project layout from CLAUDE.md
- [x] Tailwind + shadcn/ui (Radix), lucide icons, dark theme by default
- [x] ESLint 10 (typescript-eslint strict, react-hooks, react-refresh) + Prettier. `eslint-plugin-react` dropped: it doesn't support ESLint 10 yet
- [x] Vitest wired to run under Electron's Node; one sample test per process (main, shared, renderer)
- [x] Secure `BrowserWindow`: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, CSP, block `window.open` / navigation
- [x] Typed IPC skeleton: contract in `src/shared/ipc`, zod-validated `handle()` wrapper in main, `window.api` in preload; one `app:getInfo` round-trip
- [x] electron-log to `~/Library/Logs/ChannelDeck` with a token-redaction hook
- [x] Sidebar shell: Queue, Calendar, Clips, Autopost, Channels, Templates, Settings (placeholder pages with empty states), "New post" button + Cmd+N
- [x] TanStack Query + Zustand providers

**Acceptance:** app opens to the sidebar shell in dark mode; every page shows a placeholder; IPC round-trip works and rejects a malformed payload (test); renderer can't reach `require`/`process` (test via preload API surface); log file appears in `~/Library/Logs/ChannelDeck`.

## Phase 1 — Data layer

- [x] Drizzle schema for all tables in the brief: `accounts`, `twitch_accounts`, `clips`, `layout_presets`, `autopost_rules`, `posts`, `post_steps`, `templates`, `series`, `quota_usage`, `event_log`, `settings`, plus a `games` cache
- [x] Partial unique index for never-twice (decision 3); indexes on `posts(status, upload_after_utc)`, `clips(twitch_account_id, created_at_utc)`
- [x] Migrations generated by drizzle-kit and applied at startup (bundled in the packaged app)
- [x] DB at `app.getPath('userData')/channeldeck.db`, WAL mode, foreign keys on
- [x] Repositories per aggregate (no raw SQL in IPC handlers or jobs)
- [x] Typed settings store with defaults (zod schema)
- [x] Event log writer
- [x] `nextPostStatus(current, event)`: a pure transition function; `postsRepo.transition()` is the only writer of `posts.status`
- [x] `secrets` module wrapping `safeStorage` (encrypt/decrypt; refuses to run if encryption isn't available)

**Acceptance:** migrations run on a fresh DB and are idempotent; transition table fully unit-tested (every valid edge, every invalid edge rejected); never-twice index rejects a duplicate active post but allows one after cancel; settings round-trip with defaults.

## Phase 2 — Google sign-in and YouTube channels

- [x] Settings → "Import Google client file": validate it's an `installed` client, copy to userData
- [x] Loopback OAuth: 127.0.0.1 random port, PKCE (S256), `state` check, `access_type=offline`, `prompt=consent`, scopes `youtube.upload` + `youtube`, system browser via `shell.openExternal`, success page that tells you to return to the app
- [x] `channels.list` (snippet,contentDetails, mine=true) → one `accounts` row per channel; reject duplicate channel ids with a clear message
- [x] Persist refreshed tokens on the client's `tokens` event (encrypted)
- [x] `invalid_grant` → `token_status = needs_reauth`, banner, macOS notification, pause that account's jobs (calls for that channel stop until Reconnect; the Phase 4 job runner also skips accounts that need re-auth)
- [x] Channels page: YouTube section with avatar, title, handle, status, color, enabled toggle, defaults editor; Add / Reconnect / Remove
- [x] UI hint: "To add a Brand Account channel, click Add channel again and pick it in Google's account picker."
- [x] Remove: revoke token, then ask what to do with queued posts (cancel them / move to another channel / keep as drafts)
- [x] Quota logging for `channels.list` starts here (cost table in `src/shared/constants/quota.ts`)

**Acceptance:** with mocked Google, a sign-in creates an account, a duplicate is rejected, `invalid_grant` flips status to needs re-auth, remove calls revoke. By hand: real sign-in adds your channel(s); token is ciphertext in the DB; nothing token-like in the log.

## Phase 3 — Post editor and queue table (no uploading)

- [x] Post editor: channel picker, file by drag-drop / picker, ffprobe metadata (duration, resolution, size, aspect ratio), Short detection (vertical or square and ≤ 3 min), > 15 min warning
- [x] Title (≤ 100 chars, counter, no `<` `>`), description (≤ 5000 bytes, byte counter, no `<` `>`), tag chips (~500 chars total, YouTube's counting incl. quotes for spaced tags), category (`videoCategories.list`, US, cached), playlist (`playlists.list` mine, cached + refresh)
- [x] Thumbnail JPG/PNG ≤ 2 MB with preview
- [x] Made for kids (required, default from channel), notify subscribers, license, embeddable, default + audio language, synthetic media
- [x] Visibility mode; publish date/time picker in local zone with UTC value and relative time ("in 3h 20m")
- [x] Missed policy: Publish now / Ask me (default Ask me)
- [x] Save as Draft / Add to Queue; shared zod schema validates in renderer (inline errors) and again in main
- [x] Dropping a video anywhere on the window opens a new post with it filled in
- [x] Queue table: thumbnail, title, channel dot, source icon, local publish time, status, progress; filter by channel/status/source; sort by publish time; row actions Edit, Duplicate, Reveal in Finder, Unschedule, Delete draft (others appear in later phases)
- [x] `cdmedia://` protocol for previews (decision 8)

**Acceptance:** validation unit tests (title, description bytes, tags, Short detection, publishAt formatting/time zones); a draft and a queued post persist and reappear after restart. By hand: drop a vertical clip and see it flagged Short; bad title shows inline error.

## Phase 4 — Upload engine

- [x] Job runner: 30 s tick, immediate tick on start and `powerMonitor` 'resume'; job types registered (clip sync, clip download, planner, upload, status sync); per-type concurrency
- [x] `powerSaveBlocker.start('prevent-app-suspension')` held while any job runs
- [x] Upload concurrency setting 1–3 (default 1)
- [x] Steps per post: render (if needed) → insert → thumbnail → playlist, tracked in `post_steps`, each retried on its own
- [x] Pre-flight: file exists with same size (and mtime), else fail "File missing"
- [x] Resumable `videos.insert` from a file stream; byte progress pushed to renderer over IPC
- [x] Save `youtube_video_id` the moment insert succeeds; never re-insert a post that has one
- [x] Error classifier: network/5xx → retry with exponential backoff + jitter (max 5); `quotaExceeded` / `uploadLimitExceeded` → `waiting_quota` until next midnight Pacific; `invalidTitle`, `invalidDescription`, `invalidPublishAt`, `forbidden` on thumbnails (channel not verified), `youtubeSignupRequired`, `invalid_grant` → named messages
- [x] Crash recovery: on launch, any post in `uploading`/`rendering` without a video id goes back to `queued`
- [x] Quota logging for every call; Dry Run wraps the YouTube client and logs call + payload instead of sending
- [x] Notifications: upload finished, failed
- [x] Queue row actions: Upload now, Retry; live progress bar
- [x] Post-upload check: if a Public/Unlisted upload comes back locked private, show the compliance-audit message and don't retry
- [x] Also done early: missed publish time at upload follows the post's policy (ask → Needs decision, or publish now). Phase 5 adds the decision UI and status sync (Processing → Scheduled → Published).

**Acceptance:** integration test (mocked YouTube) uploads a post end-to-end through all steps; a 5xx on thumbnail retries only the thumbnail step; quotaExceeded parks the post in `waiting_quota` with the right Pacific-midnight time (DST-tested); killing mid-upload and relaunching requeues it; Dry Run makes zero HTTP calls to Google. By hand: upload a short private test video to a real channel.

## Phase 5 — Scheduling and sync

- [x] Schedule mode: `privacyStatus: private` + `publishAt` (RFC 3339 UTC, must be in the future at insert time)
- [x] `upload_after_utc` from lead time; runner only picks posts whose `upload_after_utc` has passed (or Upload now)
- [x] Missed policy at upload time: publish time passed → Publish now (upload public) or `needs_decision` + notification
- [x] Status sync every 15 min + on launch: `videos.list` (status,processingDetails), ≤ 50 ids per call; `processing → scheduled → published`; `uploadStatus` rejected/failed → `failed` + notification with reason
- [x] Reschedule an uploaded post: `videos.list` current status part → change `publishAt` → `videos.update` whole part
- [x] Unschedule: before upload → `canceled`; after upload → "Keep as private" (clear `publishAt`) or "Delete from YouTube" (`videos.delete`), each confirmed
- [x] Notifications: published
- [x] Row action: Open in YouTube Studio

**Acceptance:** tests for missed-policy branching, status sync batching (120 posts → 3 calls) and state moves, reschedule sends the full status part. By hand: schedule a real video 30 min out, watch it go Scheduled → Published while the app is closed for part of that window.

## Phase 6 — Twitch connect and clip bank

- [x] Settings: Twitch Client ID + Client Secret (secret encrypted)
- [x] Auth per decision 1; scope `channel:manage:clips` (broadcaster) or `editor:manage:clips` (editor), only the one needed; store broadcaster id, login, display name, avatar, `editor_id`; refresh-token rotation; failure → needs re-auth + pause sync
- [x] Typed Helix client: `Client-Id` + Bearer on every call, reads `Ratelimit-Remaining`/`Ratelimit-Reset`, backs off on 429
- [x] Daily sync at chosen time (default 04:00 local) + on launch/wake if last success > 24 h + Sync now; window = last success − 2 days → now; split into ≤ 7-day sub-windows; page with `after` until empty; upsert by clip id
- [x] Backfill on first connect from chosen start (default account creation date) in 7-day windows oldest-first; progress UI; cursor saved in `backfill_cursor_json`; resumes after quit
- [x] Adaptive windowing: if a window returns ≥ ~900 clips, split it in half and redo (guards the ~1,000 cap)
- [x] Get Games name cache
- [x] Download job: Get Clips Download right before downloading (≤ 10 ids/request), landscape + portrait when present, stream to temp → ffprobe verify → atomic move; retry with backoff; clips missing from the response → "Not downloadable"
- [x] On-disk layout and naming from the brief, plus thumbnail and `.json` sidecar
- [x] Clips page: tab per account; sort oldest (default) / newest / most viewed; filters (game, duration range, min views, featured, posted/unposted, date range, title search); card shows all listed fields + links to resulting YouTube videos; inline preview; bulk queue to channel / hide / re-download / delete local file
- [x] Notifications: sync results ("12 new clips")

**Acceptance:** integration test: full daily sync + download against mocked Helix (pagination, overlap dedupe, 429 backoff, a null portrait URL, an omitted clip). Unit tests: window splitting, backfill resume from saved cursor, clip filename sorting oldest→newest. By hand: connect your Twitch account, run backfill, check the Finder folder sorts by date.

## Phase 7 — Autoposting

- [x] Autopost page: rules list + editor (Twitch accounts → one YouTube channel, slots, weekdays, pick order, filters, format, layout preset, title/description templates, tags, category, playlist, made for kids, mode, look-ahead, enabled)
- [x] Slot generator in local zone (DST-safe: skipped times move to the next valid minute; repeated times use the first occurrence)
- [x] Picker: oldest unposted (default) / newest / most viewed; filters; excludes hidden, not-downloadable, and clips already active for that channel
- [x] Planner job: each tick fill empty slots in the look-ahead; posts created as `needs_approval` (Review) or `queued` (Auto); `publish_at` = slot; render step added when needed
- [x] Template rendering with `{{clip_title}} {{game}} {{broadcaster}} {{clipper}} {{clip_date}} {{clip_url}} {{views}} {{n}}`; default description credits the clipper and links the Twitch channel; output re-validated against title/description limits (truncate title safely)
- [x] Vertical conversion with ffmpeg: use portrait file if present, else layout preset (blur fill / center crop / facecam split) → 1080×1920
- [x] Crop editor: grab a sample frame, draw facecam + gameplay rectangles, save to `layout_presets.crops_json`
- [x] Bank empty → slot left empty + one notification per rule per day
- [x] Quota warning when enabled rules + queued posts would exceed 100 uploads/day or the 10,000-unit bucket
- [x] Queue: Approve action; Approve all for a rule

**Acceptance:** integration test: planner run creates the right autoposts for 3 days × 4 slots, respects never-twice, filters and pick order. Unit tests: slots across DST changes, pick order/filters, template rendering. By hand: draw a facecam split on one of your clips and check the rendered Short.

## Next patch (after Phase 7) — Clips page polish

Requested by Cody on 2026-11-13.

- [x] Channel colors for Twitch clips: each Twitch account gets a color (picker on the Channels page, like YouTube channels), shown on clip cards, account tabs, and autopost rule sources
- [x] Easier sorting by account: an **All channels** view on the Clips page next to the per-account tabs, with an account filter and sort that work across all accounts

## Phase 8 — Calendar, templates and series

- [x] Calendar week + month views, colored by channel, clip icon on autoposts
- [x] Drag to reschedule (confirm + `videos.update` when already uploaded); click empty slot → new post at that time
- [x] Templates page: manual templates with `{{n}}`, `{{date}}`, `{{channel}}`
- [x] Series: template + next number (e.g. "MW4 Day {{n}}", next 9); number consumed only when a post is queued; editing the counter allowed
- [x] Duplicate to another channel (editor action + queue row)
- [x] Swap clip for autoposts (before upload only)

**Acceptance:** tests for series counter (no double use on draft/cancel), template rendering, reschedule path. By hand: drag a scheduled video to tomorrow and confirm YouTube Studio shows the new time.

## Phase 9 — Mac polish

- [x] Tray icon with pending count and next publish time; menu: Open, Sync now, Pause jobs, Quit
- [x] Close window → stays in tray (setting); launch at login (`app.setLoginItemSettings`)
- [x] Quota meter: today's upload calls / 100 and units / 10,000, reset at midnight Pacific
- [x] Disk usage meter per Twitch account; "delete local file N days after posting" job
- [x] Settings page complete: Google client file, Twitch id/secret, clip folder, sync time, lead time, concurrency, launch at login, keep in tray, Dry Run, backup export/import (JSON, no tokens or secrets), open logs folder
- [x] App icon; re-auth banner polished; empty states reviewed

**Acceptance:** quota accounting tests incl. Pacific reset across DST; backup round-trip test proves no secrets in the export. By hand: close the window, see tray, reopen; toggle launch at login.

## Phase 10 — Packaging

- [x] electron-builder arm64 `.dmg`, unsigned; `asarUnpack` for ffmpeg/ffprobe binaries and better-sqlite3; migrations bundled
- [x] First-run checklist screen (Google client file → consent screen in production → add channel → Twitch app → connect Twitch → clip folder)
- [x] README: Google Cloud setup (APIs, OAuth Desktop client, consent screen In production), Twitch app setup (Confidential, redirect URL), where `client_secret.json` goes, `npm run dev`, building the dmg, opening an unsigned app (right-click → Open)

**Acceptance:** `npm run dist` produces a dmg; the installed app launches, runs migrations, finds ffmpeg/ffprobe, and completes a Dry Run upload.

---

## Editor (E1–E8), planned 2026-11-14

A video editor that beats Eklipse's: trim, text, crop and zoom, join clips, switch or make vertical layouts on the spot, branding and stickers, auto captions, and edit styles that autopost rules apply. It lives on an Editor page and opens from the post editor and the Clips page. Once it's polished here, it's ported to the web version. Later list: music, crossfades, new layout types.

**Design:** one `EditSpec` (`src/shared/schemas/edit.ts`): canvas (vertical / horizontal / square), segments (source, in/out, layout or frame crop with zoom), texts, overlays, captions, volume. A pure graph builder (`src/main/domain/edit.ts`) turns it into ffmpeg arguments: per-segment trim + layout or crop/zoom, `concat`, text and captions through one ASS file (libass, bundled OFL fonts), stickers through `overlay`. `posts.render_json` holds either the old vertical spec or an `EditSpec` (`version: 2`), and the upload job's render step renders either.

### E1 — Edit engine

- [x] Bundled fonts (Archivo Black, Anton, Bebas Neue; OFL) in `resources/fonts`, unpacked in the packaged app
- [x] Layout geometry moved to `src/shared/geometry.ts` so the editor preview uses the same math as the render
- [x] `EditSpec` schema; legacy vertical specs read as a one-segment edit
- [x] ASS writer for text layers (style, position, timing, fade/pop)
- [x] Graph builder: trim, join, vertical layouts, crop + zoom ramp, text, silent audio for silent sources; output name hashed over the spec
- [x] `render_json` accepts an `EditSpec`; the upload job's render step and "delete local files after posting" handle edits (every segment source is protected)

**Acceptance:** unit tests for the graph builder and ASS writer; an integration test renders tiny generated clips with the bundled ffmpeg (trim, join two sources, vertical layout, text, zoom) and checks them with ffprobe; existing render and upload tests still pass.

### E2 — Editor shell and timeline

- [x] Editor page in the sidebar: open a banked clip or a video file; the edit stays open across pages (saved projects come in E4)
- [x] Live preview drawn with the render's own geometry; plays across pieces with sound
- [x] Timeline: filmstrip and waveform per piece (made once, cached in userData/editor-cache), trim handles (ripple), split, delete, drag to reorder, zoom (buttons, Fit, ⌘ + scroll), snapping to the playhead and cuts
- [x] Undo/redo over the whole edit (a drag is one step); shortcuts: Space/K, J/L, ←/→, I/O, S, ⌫, Home/End, ⌘Z/⇧⌘Z
- [x] Canvas switch (9:16, 16:9, 1:1); Layout panel with the built-in layouts, the clip's channel's saved layouts, and New layout… drawn on the same clip
- [x] Render now with progress and cancel, a player for the result, and Show in Finder (renders folder only)

**Acceptance:** edit operations and the editor service are unit-tested; screenshot mode opens the editor on a demo clip, adds a second clip, plays across the join, splits with S, switches to 16:9 and renders.

### E3 — Text, crop and zoom

- [x] Text layers: add at the playhead (T), type, insert clip details ({{clip_title}}, {{game}}, …), three bundled fonts, size, color, outline or box (with opacity), shadow, alignment, none/fade/pop, Top/Middle/Bottom, drag on the preview, timing on the timeline's text row
- [x] The preview lays text out exactly like libass: the fonts' OS/2 metrics (shared/fonts.ts, checked against the files by a test), greedy wrapping (ASS WrapStyle 1) inside the side margins (shared/textLayout.ts)
- [x] Clip details are filled from the first banked clip in the preview, Render now and the upload render
- [x] Frame panel for 16:9 and 1:1: zoom, a slow zoom over the piece, left/right and top/bottom, every piece, reset; drag the picture to move it
- [x] Shorts guides: shades where YouTube's player covers a vertical video

**Acceptance:** text operations, layout and variable filling are unit-tested; libass glyph positions were measured with the bundled ffmpeg and match the preview's model to the pixel; screenshot mode adds a text, turns on the guides, zooms a 16:9 piece and renders, and the preview's text matches the rendered frame.

### E4 — Projects and entry points

- [x] Projects (`edit_projects`, migration 0009): every edit opened on the Editor page is a project, saved about a second after each change and on close; a list with thumbnails (a frame of the first piece, redone when it changes), canvas, length, pieces, last edit and a warning when a file is gone; Rename… and Delete… (with confirm)
- [x] Post editor: **Edit video…** opens the editor over the post (Done hands the edit back, Cancel leaves it); an edited post shows an "Edited video" card instead of the Format switch, with Remove edit
- [x] Editor: **Post…** opens the post editor with the edit (linked to its first clip when all clips are from one Twitch channel), **Export…** renders and saves a copy where you choose
- [x] Clips page: **Edit…** on a clip and in its preview, **Edit together…** for the selected clips (oldest first); clip lengths come from the files
- [x] A warning in the post editor when other clips joined into the edit are already posted to the chosen channel

**Acceptance:** project storage, autosave thumbnails, export and the posted-clips check are unit-tested; screenshot mode saves a project, posts it, opens Edit video… over the post, shows the project list and joins two clips with Edit together….

### E5 — Branding and stickers

- [x] Sticker library (`editor_assets`, migration 0010; files in userData/editor-assets named by content hash, so the same image is stored once): import PNG, JPG, WebP or GIF up to 20 MB, list, delete (refused while a project or an unposted post uses the image)
- [x] Stickers in the edit (`EditSpec.overlays`, optional so older edits still read): position, size, opacity, start and end; drawn under the text; GIFs play from when the sticker appears and loop
- [x] Render: one ffmpeg input per sticker (still images looped, GIFs `-stream_loop`), scaled with alpha, `overlay` with `enable=between(t,…)`; a missing image fails with its name
- [x] Preview: stills through `<img>`, GIF frames decoded with ImageDecoder from bytes sent over IPC (`editor:assetBytes`), so the preview shows the same frame as the render; the media protocol now also serves GIF and WebP
- [x] Sticker panel (size, opacity, corners kept clear of the Shorts UI, timing, whole video, delete), drag on the preview, a sticker row on the timeline
- [x] Watermarks: **Logo watermark…** (top right, the whole video, 85 %) and **Channel name watermark** (`{{broadcaster}}`, top left)

**Acceptance:** sticker graph and inputs, the library (import once, wrong type, delete blocked by use), sticker operations and the protocol's file types are unit-tested; real-ffmpeg tests show a still sticker only for its time and a GIF looping; screenshot mode adds a GIF sticker, a logo and a name watermark, and the preview matches the rendered frame.

### E6 — Auto captions

- [x] whisper.cpp v1.9.5 built by `scripts/build-whisper.sh` (cmake from PyPI in a throwaway folder; static, Metal embedded, any Apple Silicon Mac) into `resources/bin/whisper-cli` (7.4 MB, links only system frameworks); the self-test checks it runs from the installed app
- [x] Speech model: small.en q5_1 (190 MB) from whisper.cpp's Hugging Face page, downloaded once after the user agrees, size and SHA-256 checked, kept in userData/models (spike on Cody's clips: far better than base.en, about 20–40× real time on an M5)
- [x] Captions store each source's words in its own time (`EditSpec.captions.sources`), so trims, splits and moves never desync them; each file is transcribed once (cached)
- [x] Cleanup of whisper's output: words from tokens, markers skipped, sound tags in ( ) / [ ] dropped, an exactly repeated line dropped, bunched word starts spread out
- [x] Looks: Highlight (the spoken word colored), Pop (one word at a time), Plain; font, size, colors, outline, position, words per line, ALL CAPS; word list to correct lines (new words share the line's time)
- [x] Render and preview draw from the same caption events (shared/captions.ts), captions under the text layers
- [x] Privacy policy notes the one-time model download

**Acceptance:** caption logic, whisper JSON parsing, the model download (checksum) and the service (model required, cache) are unit-tested; a real-ffmpeg test shows captions only while their word is on screen; a real transcription test (when a model is given) hears "caption test" from macOS speech; screenshot mode makes captions from a spoken demo clip and the preview matches the render.

### E7 — Edit styles for autoposts

- [x] `edit_styles` table (name + the look: canvas, texts, stickers, caption style, the length of the edit it came from) and `autopost_rules.style_id` (migration 0011)
- [x] **Save as style** in the Editor; the editor service lists, saves (same name updates) and deletes styles; a style a rule uses can't be deleted, and stickers a style uses can't be removed from the library
- [x] Rule editor **Style** picker, with warnings for a missing caption model and a Short/wide mismatch
- [x] The planner builds an `EditSpec` from style + clip (rule layout for vertical; whole-length layers stretch to the clip, others are clamped or dropped) and renders even when Twitch has a vertical file; a rule without a style is unchanged
- [x] The upload job's render step makes the captions (cached per file) before `renderEdit`
- [ ] Backups don't include styles yet (a restored rule has none)

**Acceptance:** `editFromStyle` / `styleFromSpec`, the style service and the planner with a style are tested.

### E8

E8 polish, release, and the editor added to the web plan.

---

## TikTok (T0–T5), planned 2026-11-28

Post to TikTok accounts as well as YouTube channels: manual posts, cross-posts, and autopost rules. Based on TikTok's Content Posting API and Login Kit for Desktop docs (developers.tiktok.com, pages dated Nov 2026).

### What TikTok's API gives us (and doesn't)

- **Direct Post:** `POST /v2/post/publish/video/init/` (scope `video.publish`) with `post_info` (`title` = the caption, up to 2200 UTF-16 code units, hashtags inline; `privacy_level`; `disable_comment` / `disable_duet` / `disable_stitch`; `brand_content_toggle`; `brand_organic_toggle`; `is_aigc`; `video_cover_timestamp_ms`) and `source_info` (`FILE_UPLOAD`, `video_size`, `chunk_size`, `total_chunk_count`). Returns `publish_id` + `upload_url`.
- **Upload:** `PUT upload_url` in order, `Content-Range: bytes first-last/total`. Chunks are 5–64 MB (the last one can be up to 128 MB); a file under 5 MB goes whole; at most 1000 chunks. 206 = more, 201 = done. The `upload_url` is valid for **1 hour**. MP4/MOV/WebM, H.264/H.265, 23–60 fps, 360–4096 px on each side, up to 4 GB.
- **Status:** `POST /v2/post/publish/status/fetch/` → `PROCESSING_UPLOAD`, `PUBLISH_COMPLETE`, `FAILED` (+ `fail_reason`); `publicaly_available_post_id` (sic) only once a public post passes moderation (usually about a minute, sometimes hours).
- **Creator info:** `POST /v2/post/publish/creator_info/query/` → nickname, avatar, `privacy_level_options`, `comment_disabled` / `duet_disabled` / `stitch_disabled`, `max_video_post_duration_sec`, or an error saying the creator can't post right now.
- **No scheduled publish.** There is nothing like YouTube's `publishAt`. ChannelDeck has to send the post at the time itself.
- **Rate limits per account token:** init 6/min, creator info 20/min, status 30/min. Daily cap is "typically around 15 posts per day" per TikTok account, shared with every other app (`spam_risk_too_many_posts`).
- **Sign-in:** `https://www.tiktok.com/v2/auth/authorize/`, redirect host `127.0.0.1` with a port, and a wildcard port (`http://127.0.0.1:*/tiktok/callback/`) is allowed. PKCE S256 is required, and **TikTok wants the SHA-256 in hex, not base64url**. Access tokens last 2 h, refresh tokens 180 days, and **every refresh returns a new refresh token** (the old one stops working). Token, refresh and revoke go through `/v2/oauth/token/` and the revoke endpoint; their doc pages refuse automated reads, so T1 starts by reading them in a browser before writing the client.

### Biggest risk: TikTok's audit

Until TikTok audits the app, Direct Post **only posts "Only me" (SELF_ONLY) videos, to private TikTok accounts, for at most 5 users a day** (`unaudited_client_can_only_post_to_private_accounts`). TikTok's app review rules also say apps "must not be for private or personal use" and that apps still in development or testing won't be approved. ChannelDeck has a public repo and website, but it may still be refused.

Cody chose **Direct Post only** (2026-11-28), knowing this. If the audit is refused, the fallback is TikTok's inbox upload (`/v2/post/publish/inbox/video/init/`, scope `video.upload`: the video lands in the TikTok app's inbox and you tap Post). The client in T2 is shaped so that would be a small change (different init endpoint, extra `SEND_TO_USER_INBOX` status), but it isn't built unless Cody asks.

Second risk: **the Mac must be on and awake with ChannelDeck running** at each TikTok post time. A sleeping Mac can't be woken by the app.

### Decisions (please confirm or veto)

1. **Direct Post only**, scopes `user.info.basic` + `video.publish`. No inbox drafts. (Cody, 2026-11-28.)
2. **The app sends TikTok posts at their time.** A TikTok post's `upload_after_utc` = its `publish_at_utc` (no 24 h lead like YouTube). The upload starts at the time, so it goes live a few minutes later. If the app wasn't running or the Mac was asleep, the post's existing `missed_policy` decides: `ask` → `needs_decision` (Post now / Reschedule / Cancel), `publish_now` → send right away. A notification says when a TikTok time was missed. (Cody, 2026-11-28.) This is a core design change for TikTok only; YouTube keeps native `publishAt`.
3. **One `accounts` table with a `platform` column** (`youtube` | `tiktok`). `channel_id` holds the YouTube channel id or the TikTok `open_id`. Posts, autopost rules, series, templates, calendar colors and the never-twice index all key on `accounts.id`, so they work for TikTok without new foreign keys. Every YouTube-only path (status sync, analytics, quota, health, YouTube token refresh, channel lists that mean YouTube) filters `platform = 'youtube'`.
4. **Never-twice stays per account**: a clip can go to each YouTube channel and each TikTok account once.
5. **TikTok post fields:** `posts.tiktok_json` (privacy level, interaction toggles, commercial disclosure, AI label, cover frame), `posts.tiktok_publish_id` (unique when set) and `posts.tiktok_post_id`. `title` is the caption; `description`, tags, category, made-for-kids, playlist and thumbnail stay empty for TikTok. **When:** a TikTok post is Schedule (`visibility_mode = 'schedule'`) or Post now (`visibility_mode = 'public'`, shown as "Post now"). **Who can see it** is the separate TikTok privacy choice. YouTube's four modes don't change.
6. **States:** `queued → rendering → uploading → processing → published`. TikTok posts skip `scheduled` (they go live when processed). New post step `tiktok_upload` (init + chunks) after `render`.
7. **Never send twice:** save `tiktok_publish_id` the moment init succeeds, before the first chunk. A post with a publish id is checked with status fetch first. Past the 1-hour window with the upload unfinished, the post fails with "TikTok's upload window closed" and Retry starts a fresh init (safe: TikTok only posts once every chunk has arrived). `PUBLISH_COMPLETE` → `published`.
8. **Consent and creator info, as TikTok's sharing guidelines require:** the editor (and the rule editor) loads fresh creator info and shows the account's nickname, a privacy dropdown with **no default** built from `privacy_level_options`, Comment / Duet / Stitch toggles unchecked and greyed out when the creator disabled them, a commercial content toggle (off) with "Your brand" (Promotional content) and "Branded content" (Paid partnership) boxes (at least one needed when it's on; branded content can't be private), the Music Usage Confirmation / Branded Content Policy line with links, a preview, and "it may take a few minutes to show on your profile". Queueing the post is the consent. **Right before sending**, the job loads creator info again: if the chosen privacy is no longer offered, the video is longer than `max_video_post_duration_sec`, or the creator can't post right now, the post goes to `needs_decision` with the reason. The app never changes your privacy choice by itself.
9. **Autopost rules can target a TikTok account** (Cody, 2026-11-28). The rule stores its TikTok settings (`autopost_rules.tiktok_json`), set once with the same required UI. **TikTok rules start in Review mode** (you approve each post), since TikTok expects consent per post; Auto mode is allowed but the rule editor says so. A rule with more than 10 slots a day for one TikTok account shows a warning about the daily cap.
10. **Limits:** `spam_risk_too_many_posts` → `waiting_quota` for that account only (`accounts.upload_limited_until_utc` = now + 24 h, the same banner as YouTube's channel limit). `reached_active_user_cap` (the app's daily creator cap) → every TikTok account waits 24 h. Rate limits handled by a per-account limiter in the TikTok client, with back-off on 429.
11. **Video:** TikTok posts default to a vertical render (the same presets and editor as Shorts). Before queueing, ffprobe facts are checked against TikTok's limits (fps, size, duration).
12. **Secrets:** TikTok client key in settings, client secret in `secret.tiktokClientSecret` (`safeStorage`, never in IPC, logs or backups). Refresh tokens encrypted in `accounts.enc_refresh_token`, and the newest one is saved before the new access token is used. The redacting logger already covers `access_token`, `refresh_token`, `client_secret` and `code`.
13. **Dry Run** covers TikTok: no TikTok HTTP calls, fake ids start with `DRYRUN-`.
14. **Out of scope for now:** TikTok analytics (needs more scopes), photo posts, inbox drafts.

### T0 — TikTok developer app and website

TikTok's review wants an official website with Privacy Policy and Terms of Service links visible without opening a menu, so the website comes first.

- New `docs/terms.html` (Terms of Service), linked from the footer of **every** page (all pages repeat the footer). `index.html` and `privacy.html` URLs don't move.
- `privacy.html`: what ChannelDeck reads from TikTok (open id, display name, avatar, creator posting settings), what it sends (your videos and captions, only when you queue a post), where tokens live (encrypted on your Mac), how to disconnect. New date.
- `setup.html`: a TikTok section (create the developer app, the redirect URI, scopes, where to paste the key and secret). `features.html`: TikTok marked as coming. No pricing or strategy.
- **Cody, in the TikTok developer portal** (after the website PR is merged so the URLs are live): create an app named ChannelDeck (no "TikTok" in the name), website = the GitHub Pages home, privacy + terms URLs; add **Login Kit** (Desktop, redirect `http://127.0.0.1:*/tiktok/callback/`) and **Content Posting API** with Direct Post on; scopes `user.info.basic` + `video.publish`; add your TikTok account as a sandbox target user; copy the client key and secret. Check in the portal whether sign-in works in sandbox before review (the docs don't say).

**Acceptance:** the pages load on GitHub Pages, every footer has Terms, the privacy date is new.

### T1 — Data model and TikTok accounts

- Read TikTok's token, refresh, revoke and error-handling pages in a browser first (they refuse automated reads), then write down the exact request shapes in CLAUDE.md.
- Migration: `accounts.platform` (default `youtube`), `accounts.refresh_expires_at_utc`; `posts.tiktok_json`, `posts.tiktok_publish_id` (partial unique index), `posts.tiktok_post_id`; `autopost_rules.tiktok_json`; `tiktok_upload` step. Any table rebuild gets a test like `client.test.ts`.
- `src/main/tiktok/`: `auth.ts` (loopback on a random port, PKCE S256 hex, state check, token exchange, refresh with rotation, revoke), `client.ts` (typed `fetch`, `Authorization: Bearer`, per-account rate limiter, errors by name), `creatorInfo.ts`.
- Settings: TikTok client key + secret. Channels page: a TikTok section (connect, avatar + nickname, re-auth banner and notification, warning 7 days before the refresh token's 180 days are up, remove with revoke and the same post-history rules as YouTube).
- YouTube-only code filters `platform = 'youtube'` (about 40 files touch accounts: status sync, analytics, health, quota, YouTube refresh, pickers that mean YouTube).
- Backups: TikTok accounts by open id, imported as `needs_reauth`; no tokens or secrets.
- `tests/mocks/tiktok.ts`: fake TikTok for msw.

**Acceptance:** PKCE hex, token rotation (newest saved, old one never reused), re-auth on a failed refresh, platform filters and the migration are tested. Connecting a real TikTok account works by hand.

### T2 — Upload engine

- `domain/tiktokChunks.ts` (pure): chunk plan from the file size.
- `tiktok/upload.ts`: init → chunks with `Content-Range`; 5xx and network errors retry the chunk with backoff (5 attempts); 403 (window closed) / 404 / 416 fail the step with a clear message.
- `jobs/upload.ts` branches by platform: `render` → `tiktok_upload`; pre-flight creator info (decision 8); `upload_after_utc = publish_at_utc`; missed policy (decision 2).
- Status sync polls TikTok status for `processing` TikTok posts (within 30/min per account); `PUBLISH_COMPLETE` → `published`, saves the public post id when it appears.
- `domain/tiktokErrors.ts` (pure): retryable (`internal`, 5xx, `rate_limit_exceeded`), account limit (`spam_risk_too_many_posts`), app limit (`reached_active_user_cap`), auth (`access_token_invalid` after a failed refresh, `auth_removed`, `scope_not_authorized` → re-auth), fatal with a message written for Cody (media checks, `privacy_level_option_mismatch`, `unaudited_client_can_only_post_to_private_accounts`, `spam_risk_*`, `spam_risk_user_banned_from_posting`).
- Dry Run.

**Acceptance:** an integration test runs a full TikTok upload against the fake (multi-chunk, a 5xx retried, status → published), plus missed-time, creator-info-changed and never-twice-init tests.

### T3 — Editor, Queue and Calendar

- Post editor: TikTok accounts in the destination picker; the TikTok panel from decision 8; caption counter (2200, UTF-16); templates fill the caption; vertical render by default; TikTok limit checks.
- Cross-post: **Duplicate to another channel** lists TikTok accounts (title + description become the caption; you still pick privacy and toggles).
- Queue and Calendar: a platform icon on each post, TikTok statuses, **Open on TikTok** once the public post id is known. Tray count includes TikTok posts.
- Shared zod schema: privacy required, branded content not private, a box required when disclosure is on.

**Acceptance:** schema and editor tests; by hand, a scheduled TikTok post goes out at its time from the real app.

### T4 — Autoposts to TikTok

- Rule editor: target can be a TikTok account; TikTok settings with the required UI and fresh creator info; Review mode by default; the 10-a-day warning. Shorts render (or Twitch's vertical file) is reused.
- Planner unchanged otherwise (autoposts are ordinary posts); creator info changes at send time → `needs_decision`.

**Acceptance:** planner tests for a TikTok rule (slots, never-twice per TikTok account, skip list), Review → approve → posted by hand.

### T5 — Audit and release

- Record the demo video TikTok's review asks for (connect, a post with every required UI element, a scheduled send, the status), and write one explanation per scope.
- Submit the Content Posting API audit. Website features + changelog, README, release when Cody asks.

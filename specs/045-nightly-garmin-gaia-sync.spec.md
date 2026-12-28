# Feature: Nightly Garmin-to-Gaia Track Sync

> Copy new Garmin hiking and mountaineering GPS tracks into a dedicated Gaia GPS folder each night, without duplicating tracks.

## What

A standalone nightly sync finds new activities whose Garmin `activityType.typeKey` is `hiking` or `mountaineering`. It downloads each activity's GPX export, verifies that it contains track points with valid latitude and longitude attributes, and imports valid tracks into a configured Gaia folder. Other activity types and activities without coordinates are skipped and reported.

Garmin coordinates are feasible: Garmin's Activity API documents FIT/GPX/TCX activity files, and the already-used unofficial `python-garminconnect` client exposes `download_activity(activity_id, Garmin.ActivityDownloadFormat.GPX)`, returning the raw bytes from Garmin Connect's `/download-service/export/gpx/activity/{activity_id}` endpoint. For an outdoor activity recorded with GPS, that export carries the recorded coordinates as GPX track points; the sync still validates every export because an eligible activity may have been recorded without GPS. GPX is the safest interchange format because Gaia officially accepts it. The sync reuses `GARMIN_TOKENS`; its Gaia folder and credential are separate configuration.

Gaia does **not** publish a supported write API or OAuth flow. The automation uses Gaia's private web upload behavior with a browser-extracted `sessionid`; it is unsupported, may violate service expectations, and can break or expire without notice. The feature therefore remains opt-in and best-effort.

## Acceptance Criteria

- [ ] A standalone workflow supports nightly scheduling, manual verification runs, and enable/disable controls through GitHub Actions.
- [ ] Only exact, verified Garmin type keys for hiking and mountaineering are eligible; fixtures prove eligible and ineligible filtering.
- [ ] Each eligible activity is downloaded as GPX and is uploaded only when XML validation finds at least one valid `trkpt` latitude/longitude pair.
- [ ] Imported tracks land in the configured existing Gaia folder, and a missing or ambiguous folder fails safely without creating or choosing another folder.
- [ ] Re-running after full or partial failure creates no duplicate Gaia track; the durable identity is Garmin activity ID, not title or date.
- [ ] The Garmin activity ID is embedded in a deterministic imported-track name or description and verified to survive Gaia import; the sync checks that marker in the destination folder before uploading.
- [ ] `GARMIN_TOKENS` is reused, while Gaia session credentials and the folder identifier are stored as masked Actions secrets; neither appears in logs or artifacts.
- [ ] Authentication expiry, rate limiting, malformed/empty GPX, rejected upload, and folder-assignment failure produce a non-zero result and an actionable per-activity summary; successful tracks are not rolled back.
- [ ] Tests cover type filtering, coordinate validation, identity/idempotency, sequencing, configuration validation, and mocked Garmin/Gaia failure responses without contacting either service.
- [ ] Every run queries the last 72 hours and skips any Garmin activity ID already present in Gaia.

## Scope

### In scope
- A personal-account, opt-in nightly sync for new hiking and mountaineering tracks in a standalone workflow.
- Configurable Gaia destination folder, conservative request pacing, a 72-hour lookback, and resumable/idempotent retries.
- Setup and recovery documentation, including manual Gaia session-cookie renewal and the unsupported-API warning.

### Out of scope
- Syncing other activity types, routes/waypoints/photos, or changing the Stronger UI or Firestore schema.
- Automating Gaia login, CAPTCHA/MFA, scraping browser credentials, or claiming support from Garmin/Gaia.
- Deleting or updating Gaia tracks when a Garmin activity changes; that requires a separate conflict-policy spec.

## Notes

- Existing context: `.github/workflows/garmin-sync.yml` runs hourly, but the Gaia sync reads activities directly from Garmin and does not depend on Firestore ingestion.
- **Workflow separation decision:** use a standalone `garmin-gaia-sync.yml` workflow with its own nightly cron and manual dispatch. GitHub's workflow controls replace custom enable and UTC-hour variables.
- Garmin's official Activity API confirms activity file delivery in FIT, GPX, and TCX, but access requires an approved business integration: https://developer.garmin.com/gc-developer-program/activity-api/
- The installed client family exposes `download_activity(..., ActivityDownloadFormat.GPX)` against Garmin Connect's GPX export endpoint and returns raw bytes: https://github.com/cyberjunky/python-garminconnect/blob/981d150caeda7d632224a75f3895c08df27a2a34/garminconnect/__init__.py#L2825-L2862
- Gaia officially supports manual GPX, KML/KMZ, GeoJSON, and FIT imports: https://help.gaiagps.com/hc/en-us/articles/360052763513-Import-GPX-KML-KMZ-GeoJSON-or-FIT-Files-on-gaiagps-com
- Evidence for the automated route is explicitly unofficial: `gaiagpsclient` says Gaia has no published API, uses reverse-engineered browser behavior, and requires a browser-extracted `sessionid` that must be replaced after expiry. Its upload command accepts GPX and can move imported tracks from Gaia's temporary import folder into an exact existing folder, but the project has not shipped a change since 2023: https://github.com/kk7ds/gaiagpsclient and https://github.com/kk7ds/gaiagpsclient/blob/1ba0ea4266260ff979c7df483381d01d29fae25d/gaiagps/shell/upload.py

## Implementation decisions

- The standalone workflow runs nightly at 03:00 UTC and can be enabled, disabled,
  manually run, or rescheduled through GitHub Actions without custom gate
  variables.
- Scheduled and manual runs inspect four calendar days (today plus the prior
  three), covering the last 72 hours with date-only Garmin API bounds.
- The sync uses the existing `requests` dependency rather than adding
  the unmaintained, non-PyPI `gaiagpsclient`. It requires an immutable
  `GAIA_FOLDER_ID`, validates that ID before upload, and never creates a folder.
- `GAIA_FOLDER_ID` is stored as an Actions secret alongside `GAIA_SESSION_ID`,
  rather than as an Actions variable.
- Every imported track title contains `[Garmin activity:<activityId>]`. Duplicate
  and partial-failure recovery checks that marker across all Gaia tracks before
  uploading, then verifies folder membership before deleting Gaia's temporary
  import folder.
- After GitHub-hosted requests received 403 responses with a freshly renewed
  session, Gaia requests were moved to the existing `curl_cffi` dependency's
  Chrome impersonation. Authentication is now checked against the protected
  folder API rather than the public profile page, and the session cookie is
  scoped to the exact `www.gaiagps.com` host used by the client.
- Before uploading, the client loads Gaia's upload page to initialize the
  session's CSRF cookie, then submits that token with same-origin headers.
- Gaia retired the legacy multipart GPX import behavior used by the initial
  implementation. The sync now converts Garmin GPX points to Gaia's captured
  `/api/v3/tracks/` JSON shape and creates the track directly in
  `GAIA_FOLDER_ID`, preserving coordinates, elevation, timestamps, and summary
  statistics.
- Gaia and GPX track names now contain only the Garmin activity name. The
  durable Garmin activity ID marker is stored in Gaia's `source` metadata;
  duplicate detection also recognizes older imports whose marker remains in
  the title.
- Every workflow run checks the Garmin activity marker before upload. There is
  no duplicate override.
- Default sync window and track colors (2026-08-24, window superseded
  2026-08-25): Normal runs queried today plus the prior 29 calendar days. Each
  new Gaia track receives an independently generated random six-digit
  hexadecimal color instead of a fixed color.
- Gaia write throttling (2026-08-24): Successful authentication followed by
  repeated write-only 403 responses is treated as a temporary Gaia rejection,
  not as an expired session. Writes retry twice with exponential backoff and a
  run stops after persistent rejection so it does not continue hammering the
  same GitHub-hosted runner IP.
- Gaia rate-limit diagnostics (2026-08-24): Throttled reads and writes retry
  twice, honor numeric or HTTP-date `Retry-After` values when present, and
  otherwise retain the 30- and 60-second exponential backoff. Retry and terminal
  messages include the status and all response headers, with sensitive header
  values such as `Set-Cookie` redacted. This makes absent `Retry-After` headers
  distinguishable from diagnostics that omitted them. The
  two-second inter-write delay remains configurable; persistent backfill
  throttling should be evaluated at five- and ten-second spacing.
- Gaia throttle probing and progress logs (2026-08-25): Manual workflow runs can
  enable a write-throttle probe that repeatedly sends an idempotent update to the
  configured folder at a configurable interval, reporting each rejection and the
  first accepted elapsed time. Sync summaries now include each eligible
  activity's Garmin ID, Garmin title, GPX file name, and result for successful,
  skipped, and failed activities.
- Recent-only sync (2026-08-25): Existing Garmin GPX history was manually
  imported into Gaia. The workflow no longer offers historical backfill,
  duplicate override, or write-throttle probe controls. Nightly and manual runs
  inspect only the last 72 hours (four calendar days for Garmin's date-based
  API), and activity-ID marker checks remain mandatory so reruns never upload a
  duplicate GPX.
- Multiple sync configurations (2026-09-16): Both scripts accept
  `--activity-types` (or `GARMIN_ACTIVITY_TYPES`) as a comma-separated list of
  exact Garmin type keys, defaulting to `hiking,mountaineering`. Whitespace is
  trimmed and duplicates collapse; blank entries, display names, and wildcard
  syntax fail before authentication. No parent-type expansion is performed.
- A reusable `garmin-gaia-sync-reusable.yml` workflow receives `activity_types`
  and explicitly passed Garmin/session/folder secrets. Existing hiking runs
  retain `GAIA_FOLDER_ID` and 03:00 UTC; separate cycling and mountain-biking
  callers run at 04:00 and 05:00 UTC using `GAIA_CYCLING_FOLDER_ID` and
  `GAIA_MOUNTAIN_BIKING_FOLDER_ID`. The user will provision these folder secrets.
  Missing configuration fails explicitly; no destination fallback is allowed.
- The shared sync job serializes Gaia runs with a repository-wide concurrency
  group and never cancels a running sync. Each caller retains its own manual
  dispatch and GitHub enable/disable controls. `queue: max` preserves multiple
  pending configurations instead of replacing the previous pending job.
- The existing four-day window, global activity-ID deduplication, and folder
  recovery behavior are preserved. Overlapping configurations reuse an existing
  marked track and assign it to the requested folder, rather than upload a copy.
  Folder validation occurs before Garmin login, even when no activities match.
- Validation covers custom exact-type filtering, CLI/environment configuration,
  destination isolation and repeat runs across folders, missing configuration,
  and the reusable workflow/caller wiring, without contacting Garmin or Gaia.
- Shared Garmin credentials (2026-12-28): Callers explicitly pass the existing
  Firebase secrets for the admin-only token store. The shared job queues with
  the other Garmin consumers in `firebase-writes` to preserve token rotations.
  Gaia credentials, folders, and import behavior are unchanged.

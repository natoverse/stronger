# Garmin sync setup

Stronger imports Garmin activities and daily wellness data through scheduled
GitHub Actions and writes directly to the Firebase user's Firestore tree.

## Required secrets

| Secret | Purpose |
|---|---|
| `GARMIN_TOKENS` | Initial or replacement `garminconnect` token bundle |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | Firebase administrative service-account JSON for the shared token store and data imports |
| `FIREBASE_USER_ID` | UID for the shared token store and data imports |

The service account needs **Cloud Datastore User** access. The UID must match
the account that uses the deployed Stronger application.

Activity, Wellness, Gaia, and GPX export share the current Garmin token bundle
in the administrator-only `/syncState/{uid}/providers/garmin` document. Jobs
queue rather than refresh the same session concurrently. The browser and
user-data backup workflow do not access the token store. The GitHub secret is
only the seed: a changed secret starts a replacement session, and subsequent
runs use the latest bundle from Firestore. Do not copy the same bundle into
other local jobs or services; use a separate login for those.

## Get or renew Garmin tokens

Run these Bash commands on your own machine with Python 3.12 or newer.
No repository checkout or GitHub CLI is needed. Use the same terminal for all
steps. Never put your Garmin password or MFA code in workflow inputs, secrets,
chat, or source files.

1. Set up Python. **If a previous install failed and you're still in the same
   terminal, skip the first block and copy just the install block below.**

   ```bash
   GARMIN_AUTH_DIR="$(mktemp -d)" &&
   export GARMIN_AUTH_DIR &&
   python3 -m venv "$GARMIN_AUTH_DIR/venv"
   ```

   Install the tested version from your configured package mirror:

   ```bash
   "$GARMIN_AUTH_DIR/venv/bin/python" -m pip install \
     "garminconnect==0.3.22" "curl_cffi>=0.15.0"
   ```

   This pin matches the workflows and is past the seven-day mirror hold.
   Continue to step 2 once the install succeeds.

2. Log in interactively. Enter your Garmin email, password, and MFA code if
   requested. Password and MFA input are hidden. The new, empty token directory
   ensures renewal does not reuse an invalid cached session.

   ```bash
   "$GARMIN_AUTH_DIR/venv/bin/python" -c '
   import getpass
   import os
   from pathlib import Path
   from garminconnect import Garmin

   token_dir = Path(os.environ["GARMIN_AUTH_DIR"]) / "tokens"
   garmin = Garmin(
       email=input("Garmin email: "),
       password=getpass.getpass("Garmin password: "),
       prompt_mfa=lambda: getpass.getpass("Garmin MFA code: "),
   )
   garmin.login(str(token_dir))
   Garmin().login(str(token_dir))
   print("Login and saved-token authentication succeeded.")
   '
   ```

   `garminconnect` saves the complete bundle as `tokens/garmin_tokens.json`
   under the temporary directory. The second login verifies the saved bundle
   without credentials, matching the workflows. If login fails, stop here; do
   not replace the existing secret.

3. Print the saved JSON so you can copy it:

   ```bash
   cat "$GARMIN_AUTH_DIR/tokens/garmin_tokens.json"
   printf '\n'
   ```

   Open this repository's **Settings -> Secrets and variables -> Actions ->
   GARMIN_TOKENS -> Update** (or **New repository secret** for initial setup).
   Paste the entire JSON object as the value, not its path or a base64 encoding.
   Treat the output like a password: do not share it in chat, screenshots, or
   logs, and do not commit the file.

4. Run **Actions -> Garmin Activity Sync -> Run workflow** and **Actions ->
   Garmin Wellness Sync -> Run workflow** on `main`. Leave backfill disabled
   for this check. Confirm both runs pass their Garmin sync steps. No Firebase
   secret changes or manual Firestore edits are needed for renewal.

5. After uploading successfully, remove the token file:

   ```bash
   rm -- "$GARMIN_AUTH_DIR/tokens/garmin_tokens.json"
   unset GARMIN_AUTH_DIR
   ```

   Clear your clipboard and terminal scrollback when finished. The isolated
   Python environment remains in the temporary directory until system cleanup.

Repeat these steps if Garmin rejects the refresh token or the session is
revoked. Renew once after upgrading if the previously stored secret was
already rejected. Scheduled jobs have no Garmin password or interactive MFA,
so they cannot perform a fresh credential login themselves.
Old `garth` OAuth files or base64 token dumps are not compatible; generate a
new `garminconnect` JSON bundle instead.

## Stored data

- **Garmin Activity Sync** writes shared activity-model entries to
  `/users/{uid}/garminActivities/{year}`.
- **Garmin Wellness Sync** writes all daily wellness fields to
  `/users/{uid}/garminWellness/{year}`.
- Garmin wellness also merges available step, floor, and weekly intensity
  goals into `/users/{uid}/settings/app`.

Each yearly document contains `period`, `count`, `entries`, and `updatedAt`.
Incremental runs preserve all entries outside the fetched window.

## Run the workflows

Use **Actions -> Garmin Activity Sync** or **Actions -> Garmin Wellness Sync**.
Scheduled runs overwrite matching recent entries so partially populated days
and edited activities are refreshed. Manual backfill runs fetch the configured
full-history window and remain idempotent by source ID or date.

### Populating historical Sleep Schedule data

The wellness sync stores `sleepStartTimestampLocal`, `sleepEndTimestampLocal`,
`sleepStartTimestampGMT`, and `sleepEndTimestampGMT` from Garmin's `dailySleepDTO`
as numeric milliseconds, unchanged. Garmin's **Local** fields encode recorded
wall-clock date/time as epoch-like milliseconds, not actual UTC instants.
Decode those calendar components without applying the runner's or browser's
timezone. The **GMT** fields represent UTC instants; the local/GMT difference
can vary at each endpoint across daylight saving transitions or travel.
Never infer missing local times from GMT without a recorded offset.
Missing, nonnumeric, nonfinite, or nonpositive timestamps remain `null`;
legacy entries without these fields remain usable but have no sleep schedule.

After deploying this change, the hourly overwrite populates today and the
previous three calendar days (the last-72-hours window). For older dates:

1. Open **Actions -> Garmin Wellness Sync -> Run workflow**.
2. Select the branch containing this change and enable **backfill**.
3. Leave **overwrite** enabled and run the workflow.

`--backfill` itself implies overwrite, even if the workflow's overwrite input
is disabled. It re-fetches every date from **2021-01-01 through today** and
replaces matching daily entries, including existing history; dates outside
that range are preserved. This refreshes all wellness metrics, not just sleep.
Dates with no available Garmin sleep timestamps remain `null`. A full backfill
makes many provider requests and can take substantially longer than an hourly
run. No manual Firestore migration or timezone correction is required.

### Refreshing lactate threshold pace after the unit correction

Garmin's biometric range endpoint reports threshold speed at one tenth of m/s.
The sync multiplies that value by 10 before storing m/s; the app then formats it
as minutes per mile. For example, raw `0.319` becomes `3.19` m/s (`8:24 /mi`).

After deploying this correction, the next scheduled wellness sync replaces the
last 72 hours of incorrectly scaled data. To also repair older dates, run
**Garmin Wellness Sync** from the updated branch with **backfill** enabled.
Backfill implies overwrite and re-fetches the full wellness history since
2021-01-01; it does not multiply existing Firestore values, so reruns cannot
double-convert already corrected speeds.

### Populating historical overnight HRV

The HRV chart's overnight line uses Garmin's `hrvSummary.lastNightAvg`, stored
as `hrvLastNightAvg`. Scheduled runs fill only the last-72-hours window; run
**Garmin Wellness Sync** once with **backfill** enabled to populate older nights.

## Troubleshooting

| Symptom | Resolution |
|---|---|
| Missing `GARMIN_TOKENS` | No session has been initialized. Follow [Get or renew Garmin tokens](#get-or-renew-garmin-tokens) and store the complete JSON bundle. |
| Garmin rejected the saved session | Renew `GARMIN_TOKENS` using the steps above, then rerun both workflows. Do not delete the Firestore document or reuse an older bundle. |
| Could not read or save the Garmin token store | Check the Firebase secrets, Firestore availability, and the service account's Cloud Datastore User role. If Garmin rejects the saved session after a failed write, renew `GARMIN_TOKENS`. |
| Firestore returns `403` | Verify the service account belongs to the Firebase project and has Cloud Datastore User. |
| Data appears under the wrong account | Correct `FIREBASE_USER_ID`; workflows write only below that UID. |
| No new records are reported | The fetched source IDs already exist; this is normal for an idempotent rerun. |

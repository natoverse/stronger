# Garmin sync setup

Stronger imports Garmin activities and daily wellness data through scheduled
GitHub Actions and writes directly to the Firebase user's Firestore tree.

## Required secrets

| Secret | Purpose |
|---|---|
| `GARMIN_TOKENS` | Saved `garminconnect` token bundle |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | Firebase administrative service-account JSON |
| `FIREBASE_USER_ID` | Destination UID below `/users/{uid}` |

The service account needs **Cloud Datastore User** access. The UID must match
the account that uses the deployed Stronger application.

## Get or renew Garmin tokens

Use a private [GitHub Codespace](https://github.com/codespaces) for this
repository. This is a one-time authentication step, not an application
development setup. You need permission to update this repository's Actions
secrets. Never put your Garmin password or MFA code in workflow inputs, secrets,
chat, or source files.

1. In the Codespace terminal, create an isolated authentication environment:

   ```bash
   export GARMIN_AUTH_DIR="$(mktemp -d)"
   python3 -m venv "$GARMIN_AUTH_DIR/venv"
   "$GARMIN_AUTH_DIR/venv/bin/python" -m pip install -r scripts/requirements.txt
   ```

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

3. Upload the JSON file directly to the repository secret without printing it:

   ```bash
   gh secret set GARMIN_TOKENS --repo natoverse/stronger \
     < "$GARMIN_AUTH_DIR/tokens/garmin_tokens.json"
   ```

   If the Codespace token lacks permission to manage secrets, use an authorized
   GitHub session at **Settings -> Secrets and variables -> Actions ->
   GARMIN_TOKENS -> Update** (or **New repository secret** for initial setup).
   Paste the entire JSON file as the value, not its path or a base64 encoding.
   Treat the file like a password; do not commit it or share it in logs.

4. Run **Actions -> Garmin Activity Sync -> Run workflow** and **Actions ->
   Garmin Wellness Sync -> Run workflow** on `main`. Leave backfill disabled
   for this check. Confirm both runs pass their Garmin sync steps; no Firebase
   secret changes are needed for token renewal.

5. After uploading successfully, remove the token file and delete the temporary
   Codespace when finished:

   ```bash
   rm -- "$GARMIN_AUTH_DIR/tokens/garmin_tokens.json"
   unset GARMIN_AUTH_DIR
   ```

Repeat these steps if Garmin rejects the saved session with HTTP `401` or the
refresh token expires or is revoked. Scheduled jobs have no Garmin password or
interactive MFA, so they cannot perform a fresh credential login themselves.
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

## Troubleshooting

| Symptom | Resolution |
|---|---|
| Missing `GARMIN_TOKENS` | Follow [Get or renew Garmin tokens](#get-or-renew-garmin-tokens) and store the complete JSON bundle. |
| `Failed to retrieve social profile: token rejected (HTTP 401)` | Renew `GARMIN_TOKENS` using the steps above, then rerun both workflows. This is Garmin authentication, not Firestore permissions or `--overwrite`; if a fresh bundle is also rejected, investigate Garmin or the upstream client rather than retrying the same secret. |
| Firestore returns `403` | Verify the service account belongs to the Firebase project and has Cloud Datastore User. |
| Data appears under the wrong account | Correct `FIREBASE_USER_ID`; workflows write only below that UID. |
| No new records are reported | The fetched source IDs already exist; this is normal for an idempotent rerun. |

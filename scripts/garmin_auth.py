"""Share rotating Garmin credentials across serialized sync jobs."""

import hashlib
import json
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path

from firestore_sync import get_firestore_access, read_document, update_document


@contextmanager
def garmin_session():
    import requests
    from garminconnect import Garmin
    from garminconnect.exceptions import GarminConnectAuthenticationError

    seed = os.environ.get("GARMIN_TOKENS", "").strip()
    service_key = os.environ.get("FIREBASE_SERVICE_ACCOUNT_KEY")
    uid = os.environ.get("FIREBASE_USER_ID")
    if not service_key or not uid:
        raise SystemExit("Missing FIREBASE_SERVICE_ACCOUNT_KEY or FIREBASE_USER_ID")

    segments = ["syncState", uid, "providers", "garmin"]
    seed_digest = hashlib.sha256(seed.encode()).hexdigest() if seed else None
    with requests.Session() as session, tempfile.TemporaryDirectory(prefix="garmin-tokens-") as directory:
        try:
            project, token = get_firestore_access(service_key)
            saved = read_document(session, project, token, segments)["data"]
        except Exception:
            raise RuntimeError("Could not read the Garmin token store in Firestore") from None

        replacing = bool(seed and (not saved or saved.get("seedDigest") != seed_digest))
        bundle = seed if replacing else (saved or {}).get("bundle")
        if not bundle:
            raise SystemExit("Missing GARMIN_TOKENS: no Garmin session has been initialized")
        if not replacing:
            seed_digest = saved["seedDigest"]
        try:
            initial = json.loads(bundle)
            if not isinstance(initial, dict) or not initial.get("di_token") or not initial.get("di_refresh_token"):
                raise ValueError
        except (ValueError, TypeError):
            raise RuntimeError("Invalid Garmin token bundle; renew GARMIN_TOKENS") from None

        token_file = Path(directory) / "garmin_tokens.json"
        with open(token_file, "x", encoding="utf-8", opener=_private_file) as file:
            file.write(bundle)
        garmin = Garmin()
        pending = None

        def save_pending():
            nonlocal saved, pending
            if pending is None:
                return
            updated = pending

            def replace(expected):
                if expected == updated:
                    return None  # The previous write may have succeeded before a timeout.
                if expected != saved:
                    raise RuntimeError("Garmin token store changed outside this job")
                return updated

            try:
                # Backfills can outlast the access token obtained for the initial read.
                _, access_token = get_firestore_access(service_key)
                update_document(session, project, access_token, segments, replace)
            except Exception:
                raise RuntimeError("Could not save refreshed Garmin tokens in Firestore") from None
            saved = updated
            pending = None

        def persist_tokens(_path=None, *, verified=False):
            nonlocal pending
            current_bundle = garmin.client.dumps()
            current = json.loads(current_bundle)
            if (
                current.get("di_token") and current.get("di_refresh_token")
                and (current != initial or (verified and replacing))
            ):
                updated = {"bundle": current_bundle, "seedDigest": seed_digest}
                if saved != updated:
                    pending = updated
            save_pending()

        # garminconnect calls dump after each refresh, including during login.
        # It treats dump failures as best-effort, so checkpoint again on exit.
        garmin.client.dump = persist_tokens
        try:
            try:
                garmin.login(directory)
            except GarminConnectAuthenticationError:
                raise RuntimeError(
                    "Garmin rejected the saved session; renew GARMIN_TOKENS using GARMIN_SYNC_SETUP.md"
                ) from None
            persist_tokens(verified=True)
            yield garmin
        finally:
            persist_tokens()


def _private_file(path, flags):
    return os.open(path, flags, 0o600)

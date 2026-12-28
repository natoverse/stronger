"""Exercise the real Garmin client's token lifecycle without network calls."""

import json
import os
import unittest
from unittest.mock import patch

from garminconnect import Garmin
from garminconnect.client import Client
from garminconnect.exceptions import GarminConnectAuthenticationError

import garmin_auth


def bundle(version):
    return {
        "di_token": f"test-access-{version}",
        "di_refresh_token": f"test-refresh-{version}",
        "di_client_id": "test-client",
    }


class SharedGarminSessionTest(unittest.TestCase):
    def setUp(self):
        self.seed = json.dumps(bundle(1))
        self.record = None
        self.writes = []
        self.enterContext(patch.dict(os.environ, {
            "GARMIN_TOKENS": self.seed,
            "FIREBASE_SERVICE_ACCOUNT_KEY": "test-key",
            "FIREBASE_USER_ID": "test-user",
        }, clear=True))
        self.enterContext(patch.object(
            garmin_auth, "get_firestore_access", return_value=("test-project", "firestore-token"),
        ))
        self.reader = self.enterContext(patch.object(
            garmin_auth, "read_document", side_effect=lambda *args: {"data": self.record},
        ))
        self.writer = self.enterContext(patch.object(
            garmin_auth, "update_document", side_effect=self.update,
        ))
        self.profile = self.enterContext(patch.object(Garmin, "_load_profile_and_settings"))
        self.expiring = self.enterContext(patch.object(Client, "_token_expires_soon", return_value=False))
        self.enterContext(patch.object(Client, "_refresh_di_token", self.rotate))

    def update(self, _session, _project, _token, path, transform):
        self.assertEqual(path, ["syncState", "test-user", "providers", "garmin"])
        change = transform(self.record)
        if change is not None:
            self.writes.append(change)
            self.record = change

    @staticmethod
    def rotate(client):
        version = int(client.di_token.rsplit("-", 1)[1]) + 1
        client.loads(json.dumps(bundle(version)))

    def test_consumers_share_rotations_during_login_and_later_api_calls(self):
        self.expiring.return_value = True
        with garmin_auth.garmin_session() as garmin:
            self.assertEqual(json.loads(self.record["bundle"]), bundle(2))
            garmin.client._refresh_session()
            self.assertEqual(json.loads(self.record["bundle"]), bundle(3))

        self.expiring.return_value = False
        with garmin_auth.garmin_session() as garmin:
            self.assertEqual(json.loads(garmin.client.dumps()), bundle(3))
        self.assertEqual(len(self.writes), 2)

    def test_changed_seed_replaces_state_only_after_login(self):
        with garmin_auth.garmin_session():
            pass
        old_record = self.record
        os.environ["GARMIN_TOKENS"] = json.dumps(bundle(5))
        self.profile.side_effect = GarminConnectAuthenticationError("rejected")
        with self.assertRaisesRegex(RuntimeError, "renew GARMIN_TOKENS"):
            with garmin_auth.garmin_session():
                self.fail("Rejected login must not proceed")
        self.assertEqual(self.record, old_record)

        self.profile.side_effect = None
        with garmin_auth.garmin_session() as garmin:
            self.assertEqual(json.loads(garmin.client.dumps()), bundle(5))
        with patch.dict(os.environ, {"GARMIN_TOKENS": ""}):
            with garmin_auth.garmin_session() as garmin:
                self.assertEqual(json.loads(garmin.client.dumps()), bundle(5))
        self.assertEqual(len(self.writes), 2)

    def test_retries_failed_refresh_write_even_when_downstream_work_fails(self):
        with garmin_auth.garmin_session():
            pass
        self.writer.side_effect = [OSError("unavailable")]
        with self.assertRaisesRegex(ValueError, "downstream failure"):
            with garmin_auth.garmin_session() as garmin:
                garmin.client._refresh_session()
                self.assertEqual(json.loads(self.record["bundle"]), bundle(1))
                self.writer.side_effect = self.update
                raise ValueError("downstream failure")
        self.assertEqual(json.loads(self.record["bundle"]), bundle(2))

    def test_saves_rotation_even_if_profile_load_fails(self):
        self.expiring.return_value = True
        self.profile.side_effect = GarminConnectAuthenticationError("rejected")
        with self.assertRaisesRegex(RuntimeError, "renew GARMIN_TOKENS"):
            with garmin_auth.garmin_session():
                self.fail("Rejected login must not proceed")
        self.assertEqual(json.loads(self.record["bundle"]), bundle(2))

    def test_unavailable_store_does_not_consume_seed_or_leak_details(self):
        self.reader.side_effect = RuntimeError(self.seed)
        with self.assertRaisesRegex(RuntimeError, "^Could not read the Garmin token store in Firestore$"):
            with garmin_auth.garmin_session():
                self.fail("Store failure must block Garmin login")
        self.profile.assert_not_called()
        self.writer.assert_not_called()


if __name__ == "__main__":
    unittest.main()

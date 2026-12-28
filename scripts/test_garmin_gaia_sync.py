#!/usr/bin/env python3
"""Offline tests for the Garmin-to-Gaia sync."""

import argparse
import importlib.util
import os
import sys
import tempfile
import types
import xml.etree.ElementTree as ET
from datetime import date
from pathlib import Path
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "garmin_gaia_sync", os.path.join(_HERE, "garmin-gaia-sync.py")
)
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)

VALID_GPX = b"""<?xml version="1.0"?>
<gpx xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Old name</name><trkseg>
    <trkpt lat="47.1" lon="-122.2"><ele>100</ele><time>2026-08-23T00:00:00Z</time></trkpt>
    <trkpt lat="47.1001" lon="-122.2001"><ele>105</ele><time>2026-08-23T00:00:10Z</time></trkpt>
  </trkseg></trk>
</gpx>"""


class FakeCookies:
    def __init__(self):
        self.values = []

    def set(self, name, value, **kwargs):
        self.values.append((name, value, kwargs))

    def get(self, name):
        matches = [value for key, value, _ in self.values if key == name]
        return matches[-1] if matches else None


class FakeSession:
    def __init__(
        self, status_code=200, response_url=None, content=b"", headers=None
    ):
        self.headers = {}
        self.cookies = FakeCookies()
        self.requests = []
        self.status_code = status_code
        self.response_url = response_url
        self.content = content
        self.response_headers = headers or {}

    def request(self, method, url, **kwargs):
        self.requests.append((method, url, kwargs))
        return types.SimpleNamespace(
            status_code=self.status_code,
            url=self.response_url or url,
            ok=self.status_code < 400,
            content=self.content,
            headers=self.response_headers,
        )


def test_gaia_client_uses_browser_impersonation_and_exact_cookie_host():
    created = []

    def session_factory(**kwargs):
        created.append(kwargs)
        return FakeSession()

    fake_curl_cffi = types.SimpleNamespace(
        requests=types.SimpleNamespace(Session=session_factory)
    )
    with mock.patch.dict(sys.modules, {"curl_cffi": fake_curl_cffi}):
        client = sync.GaiaClient("secret", request_delay=0)

    assert created == [{"impersonate": "chrome"}]
    assert client.session.cookies.values == [
        ("sessionid", "secret", {"domain": "www.gaiagps.com"})
    ]
    assert client.session.headers == {}


def test_auth_verification_uses_protected_api_endpoint():
    session = FakeSession()
    client = sync.GaiaClient("secret", request_delay=0, session=session)
    client.verify_auth()
    assert session.requests == [
        (
            "GET",
            "https://www.gaiagps.com/api/objects/folder/",
            {"params": {"count": "1", "page": "1"}},
        )
    ]


def test_auth_verification_rejects_unauthorized_session():
    for status_code in (401, 403):
        client = sync.GaiaClient(
            "secret",
            request_delay=0,
            session=FakeSession(status_code=status_code),
        )
        try:
            client.verify_auth()
            raise AssertionError("Expected invalid Gaia session to fail")
        except RuntimeError as error:
            assert str(error) == (
                f"Gaia session expired or was rejected (status {status_code})"
            )


def test_create_track_uses_captured_json_endpoint_and_csrf_headers():
    session = FakeSession()
    client = sync.GaiaClient("secret", request_delay=0, session=session)
    client.session.cookies.set(
        "csrftoken", "csrf-secret", domain="www.gaiagps.com"
    )
    with mock.patch.object(sync.random, "randrange", return_value=0x12AB34):
        client.create_track(VALID_GPX, "Ridge", "folder", "123")

    assert session.requests[0][:2] == (
        "GET",
        "https://www.gaiagps.com/map/",
    )
    upload_request = session.requests[1][2]
    assert session.requests[1][:2] == (
        "POST",
        "https://www.gaiagps.com/api/v3/tracks/",
    )
    assert upload_request["headers"]["X-CSRFToken"] == "csrf-secret"
    payload = upload_request["json"]
    assert len(payload) == 1
    assert payload[0]["geometry"]["type"] == "LineString"
    assert payload[0]["geometry"]["coordinates"][0] == [
        -122.2,
        47.1,
        100.0,
        1787443200,
    ]
    assert payload[0]["name"] == "Ridge"
    assert payload[0]["source"] == "[Garmin activity:123]"
    assert payload[0]["hex_color"] == "#12AB34"
    assert payload[0]["parent_folder_id"] == "folder"
    assert payload[0]["stats"]["point_count"] == 2
    assert payload[0]["create_date"] == "2026-08-23T00:00:00.000Z"


def test_create_track_fails_without_csrf_token():
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=FakeSession(),
    )
    try:
        client.create_track(VALID_GPX, "title", "folder", "123")
        raise AssertionError("Expected missing Gaia CSRF token to fail")
    except RuntimeError as error:
        assert str(error) == "Gaia map page did not provide a CSRF token"


def test_write_rejection_retries_with_exponential_backoff():
    session = FakeSession(status_code=403)
    delays = []
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=session,
        write_attempts=3,
        retry_delay=5,
        sleep=delays.append,
    )
    try:
        client._request("POST", "/api/v3/tracks/")
        raise AssertionError("Expected rejected Gaia write to fail")
    except sync.GaiaWriteRejected as error:
        assert "temporarily rate limited" in str(error)
    assert delays == [5, 10]
    assert len(session.requests) == 3


def test_write_rejection_honors_retry_after():
    session = FakeSession(status_code=429, headers={"Retry-After": "7"})
    delays = []
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=session,
        write_attempts=2,
        sleep=delays.append,
    )
    try:
        client._request("PUT", "/api/objects/folder/1/")
        raise AssertionError("Expected rate-limited Gaia write to fail")
    except sync.GaiaWriteRejected:
        pass
    assert delays == [7]


def test_rate_limit_honors_retry_after_http_date_for_reads():
    session = FakeSession(
        status_code=429,
        headers={
            "Date": "Mon, 24 Aug 2026 19:26:00 GMT",
            "Retry-After": "Mon, 24 Aug 2026 19:27:15 GMT",
        },
    )
    delays = []
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=session,
        write_attempts=2,
        sleep=delays.append,
    )
    try:
        client._request("GET", "/api/objects/track/")
        raise AssertionError("Expected rate-limited Gaia read to fail")
    except sync.GaiaRateLimited as error:
        assert "Retry-After=Mon, 24 Aug 2026 19:27:15 GMT" in str(error)
    assert delays == [75]
    assert len(session.requests) == 2


def test_failure_reports_all_response_headers_and_redacts_sensitive_values():
    session = FakeSession(
        status_code=429,
        headers={
            "CF-Ray": "diagnostic-id",
            "Content-Type": "text/html",
            "Retry-After": "7",
            "RateLimit-Remaining": "0",
            "X-Api-Key": "api-secret",
            "X-RateLimit-Reset": "1787599662",
            "Set-Cookie": "secret",
        },
    )
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=session,
        write_attempts=1,
    )
    try:
        client._request("GET", "/api/objects/track/")
        raise AssertionError("Expected rate-limited Gaia read to fail")
    except sync.GaiaRateLimited as error:
        message = str(error)
        assert "status 429" in message
        assert "Retry-After=7" in message
        assert "RateLimit-Remaining=0" in message
        assert "X-RateLimit-Reset=1787599662" in message
        assert "CF-Ray=diagnostic-id" in message
        assert "Content-Type=text/html" in message
        assert "Set-Cookie=<redacted>" in message
        assert "X-Api-Key=<redacted>" in message
        assert "secret" not in message


def test_failure_reports_short_response_body():
    session = FakeSession(
        status_code=403,
        content=b'{"detail":"Request was throttled. Expected available in 7200 seconds."}',
    )
    client = sync.GaiaClient(
        "secret",
        request_delay=0,
        session=session,
        write_attempts=1,
    )
    try:
        client._request("PUT", "/api/objects/folder/1/")
        raise AssertionError("Expected rejected Gaia write to fail")
    except sync.GaiaWriteRejected as error:
        message = str(error)
        assert "body:" in message
        assert "7200 seconds" in message


def test_filters_exact_activity_types():
    assert sync.eligible_activity({"activityType": {"typeKey": "hiking"}})
    assert sync.eligible_activity({"activityType": {"typeKey": "mountaineering"}})
    assert not sync.eligible_activity({"activityType": {"typeKey": "walking"}})
    assert not sync.eligible_activity({"activityType": {"typeKey": "Hiking"}})
    assert not sync.eligible_activity({"activityType": "hiking"})


def test_parses_custom_exact_activity_types():
    selected = sync.parse_activity_types(" cycling, mountain_biking,cycling ")
    assert selected == frozenset({"cycling", "mountain_biking"})
    for key in ("cycling", "mountain_biking"):
        assert sync.eligible_activity({"activityType": {"typeKey": key}}, selected)
    for key in ("hiking", "Cycling", "indoor_cycling", "gravel_cycling", None):
        assert not sync.eligible_activity({"activityType": {"typeKey": key}}, selected)
    assert not sync.eligible_activity({}, selected)
    assert not sync.eligible_activity(
        {"activityType": {"typeKey": "mountain_biking"}}, frozenset({"cycling"})
    )


def test_rejects_blank_or_malformed_type_lists():
    for value in ("", " ", ",", "cycling,", ",hiking", "hiking,,cycling",
                  "Cycling", "mountain biking", "*", "cycling;echo bad"):
        try:
            sync.parse_activity_types(value)
            raise AssertionError(f"Expected invalid selection to fail: {value!r}")
        except argparse.ArgumentTypeError:
            pass


def test_activity_argument_defaults_environment_and_cli_precedence():
    for environment, argv, expected in (
        ({}, [], {"hiking", "mountaineering"}),
        ({"GARMIN_ACTIVITY_TYPES": "cycling"}, [], {"cycling"}),
        ({"GARMIN_ACTIVITY_TYPES": "hiking"},
         ["--activity-types", "mountain_biking"], {"mountain_biking"}),
    ):
        with mock.patch.dict(os.environ, environment, clear=True):
            parser = argparse.ArgumentParser()
            sync.add_activity_types_argument(parser)
            assert parser.parse_args(argv).activity_types == frozenset(expected)


def test_main_passes_selected_types_and_folder_without_logging_folder():
    for argv, selected in (
        ([], frozenset({"cycling"})),
        (["--activity-types", "mountain_biking"], frozenset({"mountain_biking"})),
    ):
        with (
            mock.patch.dict(os.environ, {
                "GARMIN_TOKENS": "tokens",
                "GAIA_SESSION_ID": "session",
                "GAIA_FOLDER_ID": "private-folder",
                "GARMIN_ACTIVITY_TYPES": "cycling",
            }, clear=True),
            mock.patch.object(sync, "GaiaClient") as client,
            mock.patch.object(sync, "garmin_session") as login,
            mock.patch.object(sync, "run", return_value=([], 0)) as run,
            mock.patch("builtins.print") as output,
        ):
            client.return_value.list_objects.return_value = [
                {"id": "private-folder", "tracks": []}
            ]
            sync.main(argv)
            client.return_value.verify_auth.assert_called_once()
            run.assert_called_once_with(
                login.return_value.__enter__.return_value, Path("gaia-gpx"),
                gaia=client.return_value, folder_id="private-folder",
                activity_types=selected,
            )
            messages = " ".join(str(call) for call in output.call_args_list)
            assert "private-folder" not in messages
            assert "No eligible activities found for: " + ", ".join(selected) in messages


def test_main_rejects_missing_folder_and_invalid_types_before_authentication():
    for overrides in (
        {"GAIA_FOLDER_ID": ""},
        {"GAIA_FOLDER_ID": " "},
        {"GARMIN_ACTIVITY_TYPES": ""},
        {"GARMIN_ACTIVITY_TYPES": "cycling,"},
    ):
        with (
            mock.patch.dict(os.environ, {
                "GARMIN_TOKENS": "tokens",
                "GAIA_SESSION_ID": "session",
                "GAIA_FOLDER_ID": "folder",
                **overrides,
            }, clear=True),
            mock.patch.object(sync, "GaiaClient") as client,
            mock.patch.object(sync, "garmin_session") as login,
        ):
            try:
                sync.main([])
                raise AssertionError("Expected invalid configuration to fail")
            except SystemExit as error:
                assert error.code != 0
            client.assert_not_called()
            login.assert_not_called()


def test_main_validates_destination_before_garmin_login():
    with (
        mock.patch.dict(os.environ, {
            "GARMIN_TOKENS": "tokens",
            "GAIA_SESSION_ID": "session",
            "GAIA_FOLDER_ID": "missing",
        }, clear=True),
        mock.patch.object(sync, "GaiaClient") as client,
        mock.patch.object(sync, "garmin_session") as login,
    ):
        client.return_value.list_objects.return_value = []
        try:
            sync.main([])
            raise AssertionError("Expected missing destination to fail")
        except RuntimeError as error:
            assert "matched 0 objects" in str(error)
        login.assert_not_called()


def test_prepares_valid_gpx_with_activity_name_only():
    prepared = sync.prepare_gpx(VALID_GPX, "Ridge")
    root = ET.fromstring(prepared)
    names = [node.text for node in root.iter() if node.tag.endswith("}name")]
    assert names == ["Ridge"]


def test_rejects_out_of_range_or_missing_coordinates():
    no_coordinates = b"<gpx><trk><trkseg><trkpt lat='91' lon='0'/></trkseg></trk></gpx>"
    assert sync.prepare_gpx(no_coordinates, "title") is None
    assert sync.prepare_gpx(b"<gpx><trk/></gpx>", "title") is None


def test_malformed_and_empty_gpx_fail():
    for value in (b"", b"<gpx>"):
        try:
            sync.prepare_gpx(value, "title")
            raise AssertionError("Expected invalid GPX to fail")
        except ValueError:
            pass


def test_activity_title_uses_activity_name_only():
    first = {"activityId": 123, "activityName": "Ridge", "startTimeLocal": "2026-01-01"}
    renamed = {"activityId": 123, "activityName": "New name", "startTimeLocal": "2026-02-02"}
    assert sync.activity_title(first) == "Ridge"
    assert sync.activity_title(renamed) == "New name"
    try:
        sync.activity_title({"activityId": 123, "activityName": " "})
        raise AssertionError("Expected missing activity name to fail")
    except ValueError as error:
        assert str(error) == "missing Garmin activity name"


class FakeGaia:
    def __init__(self, folders, tracks):
        self.folders = folders
        self.tracks = tracks
        self.uploads = 0
        self.deleted = []

    def list_objects(self, object_type):
        return self.folders if object_type == "folder" else self.tracks

    def create_track(self, gpx_bytes, title, folder_id, activity_id):
        self.uploads += 1
        track_id = "new-track" if self.uploads == 1 else f"new-track-{self.uploads}"
        destination = next(folder for folder in self.folders if folder["id"] == folder_id)
        destination["tracks"].append(track_id)
        self.tracks.append(
            {
                "id": track_id,
                "name": title,
                "source": sync.activity_marker(activity_id),
            }
        )

    def put_folder(self, folder):
        return True

    def delete_folder(self, folder_id):
        self.deleted.append(folder_id)


def test_duplicate_in_destination_is_skipped():
    gaia = FakeGaia(
        [{"id": "destination", "tracks": ["existing"]}],
        [
            {
                "id": "existing",
                "title": "Ridge",
                "source": "[Garmin activity:123]",
            }
        ],
    )
    result = sync.sync_gpx_to_gaia(
        gaia, VALID_GPX, "title", "destination", "123"
    )
    assert result == "duplicate"
    assert gaia.uploads == 0


def test_partial_failure_track_is_recovered_without_upload():
    gaia = FakeGaia(
        [{"id": "destination", "tracks": []}],
        [{"id": "existing", "title": "[Garmin activity:123] - Ridge"}],
    )
    result = sync.sync_gpx_to_gaia(
        gaia, VALID_GPX, "title", "destination", "123"
    )
    assert result == "recovered"
    assert gaia.uploads == 0
    assert gaia.folders[0]["tracks"] == ["existing"]


def test_legacy_title_marker_is_still_recognized():
    gaia = FakeGaia(
        [{"id": "destination", "tracks": ["existing"]}],
        [{"id": "existing", "title": "[Garmin activity:123] - Ridge"}],
    )
    result = sync.sync_gpx_to_gaia(
        gaia, VALID_GPX, "Ridge", "destination", "123"
    )
    assert result == "duplicate"
    assert gaia.uploads == 0


def test_upload_creates_track_in_destination_folder():
    gaia = FakeGaia([{"id": "destination", "tracks": []}], [])
    result = sync.sync_gpx_to_gaia(
        gaia, VALID_GPX, "title", "destination", "123"
    )
    assert result == "uploaded"
    assert gaia.folders[0]["tracks"] == ["new-track"]
    assert gaia.deleted == []


def test_missing_or_ambiguous_folder_fails_before_upload():
    for folders in (
        [],
        [{"id": "destination", "tracks": []}, {"id": "destination", "tracks": []}],
    ):
        gaia = FakeGaia(folders, [])
        try:
            sync.sync_gpx_to_gaia(
                gaia, VALID_GPX, "title", "destination", "123"
            )
            raise AssertionError("Expected folder validation to fail")
        except RuntimeError:
            pass
        assert gaia.uploads == 0


def test_each_track_gets_a_random_color():
    with mock.patch.object(
        sync.random, "randrange", side_effect=(0x000001, 0xABCDEF)
    ):
        first = sync.gaia_track_payload(VALID_GPX, "First", "folder", "123")
        second = sync.gaia_track_payload(VALID_GPX, "Second", "folder", "456")

    assert first["hex_color"] == "#000001"
    assert second["hex_color"] == "#ABCDEF"


def test_default_window_covers_last_72_hours():
    assert sync.activity_date_range(today=date(2026, 8, 24)) == (
        "2026-08-21",
        "2026-08-25",
    )


class FakeGarmin:
    class ActivityDownloadFormat:
        GPX = "gpx"

    def get_activities_by_date(self, start_date, end_date):
        assert (start_date, end_date) == ("2026-08-21", "2026-08-25")
        return [
            {
                "activityId": 123,
                "activityName": "Ridge",
                "activityType": {"typeKey": "hiking"},
            },
            {"activityId": 456, "activityType": {"typeKey": "running"}},
        ]

    def download_activity(self, activity_id, download_format):
        assert activity_id == "123"
        return VALID_GPX


def test_run_uploads_only_eligible_valid_tracks():
    with tempfile.TemporaryDirectory() as directory:
        gaia = FakeGaia([{"id": "destination", "tracks": []}], [])
        summary, failures = sync.run(
            FakeGarmin(),
            Path(directory),
            gaia,
            "destination",
            today=date(2026, 8, 24),
        )
        assert failures == 0
        assert summary == [
            {
                "activity_id": "123",
                "title": "Ridge",
                "gpx_name": "garmin-123.gpx",
                "result": "uploaded",
            }
        ]
        assert [path.name for path in Path(directory).iterdir()] == ["garmin-123.gpx"]


def test_multiple_type_configurations_isolate_folders_and_deduplicate():
    garmin = mock.Mock()
    garmin.get_activities_by_date.return_value = [
        {"activityId": index, "activityName": key, "activityType": {"typeKey": key}}
        for index, key in enumerate(
            ("hiking", "cycling", "mountain_biking", "indoor_cycling"), start=1
        )
    ]
    garmin.download_activity.return_value = VALID_GPX
    gaia = FakeGaia(
        [{"id": folder, "tracks": []} for folder in ("hiking", "cycling", "mtb", "both")],
        [],
    )
    with tempfile.TemporaryDirectory() as directory:
        for key, folder, activity_id in (
            ("hiking", "hiking", "1"),
            ("cycling", "cycling", "2"),
            ("mountain_biking", "mtb", "3"),
        ):
            output = Path(directory) / folder
            for expected in ("uploaded", "duplicate"):
                summary, failures = sync.run(
                    garmin, output, gaia, folder, today=date(2026, 8, 24),
                    activity_types=sync.parse_activity_types(key),
                )
                assert failures == 0
                assert [(item["activity_id"], item["result"]) for item in summary] == [
                    (activity_id, expected)
                ]
                assert [path.name for path in output.iterdir()] == [
                    f"garmin-{activity_id}.gpx"
                ]
        summary, failures = sync.run(
            garmin, Path(directory) / "both", gaia, "both",
            activity_types=sync.parse_activity_types("cycling,mountain_biking"),
        )
    assert failures == 0
    assert [item["result"] for item in summary] == ["recovered", "recovered"]
    assert gaia.uploads == 3
    assert [folder["tracks"] for folder in gaia.folders] == [
        ["new-track"], ["new-track-2"], ["new-track-3"], ["new-track-2", "new-track-3"]
    ]


def test_run_reports_missing_title_without_downloading():
    class MissingTitleGarmin(FakeGarmin):
        def __init__(self):
            self.downloads = 0

        def get_activities_by_date(self, start_date, end_date):
            return [
                {
                    "activityId": 123,
                    "activityName": " ",
                    "activityType": {"typeKey": "hiking"},
                }
            ]

        def download_activity(self, activity_id, download_format):
            self.downloads += 1
            return VALID_GPX

    with tempfile.TemporaryDirectory() as directory:
        garmin = MissingTitleGarmin()
        summary, failures = sync.run(
            garmin,
            Path(directory),
            FakeGaia([{"id": "destination", "tracks": []}], []),
            "destination",
            today=date(2026, 8, 24),
        )
    assert failures == 1
    assert summary == [
        {
            "activity_id": "123",
            "title": "(unnamed)",
            "gpx_name": "garmin-123.gpx",
            "result": "failed: missing Garmin activity name",
        }
    ]
    assert garmin.downloads == 0


class RejectingGaia(FakeGaia):
    def create_track(self, gpx_bytes, title, folder_id, activity_id):
        self.uploads += 1
        raise sync.GaiaWriteRejected("rate limited")


def test_run_stops_after_persistent_gaia_write_rejection():
    class TwoActivityGarmin(FakeGarmin):
        def get_activities_by_date(self, start_date, end_date):
            return [
                {
                    "activityId": 123,
                    "activityName": "First",
                    "activityType": {"typeKey": "hiking"},
                },
                {
                    "activityId": 124,
                    "activityName": "Second",
                    "activityType": {"typeKey": "hiking"},
                },
            ]

    with tempfile.TemporaryDirectory() as directory:
        gaia = RejectingGaia([{"id": "destination", "tracks": []}], [])
        summary, failures = sync.run(
            TwoActivityGarmin(),
            Path(directory),
            gaia,
            "destination",
            today=date(2026, 8, 24),
        )
    assert failures == 1
    assert summary == [
        {
            "activity_id": "123",
            "title": "First",
            "gpx_name": "garmin-123.gpx",
            "result": "failed: rate limited",
        }
    ]
    assert gaia.uploads == 1


def _run():
    tests = [value for key, value in sorted(globals().items()) if key.startswith("test_")]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n{len(tests)} passed")


if __name__ == "__main__":
    _run()

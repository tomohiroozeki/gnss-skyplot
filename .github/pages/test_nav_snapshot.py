"""Run from .github with python -B -m unittest pages.test_nav_snapshot."""
from http.client import RemoteDisconnected
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, call, patch
from urllib.error import HTTPError, URLError

from . import build, nav_snapshot as nav


def response(data=b"bad", url=nav.URL, length=None):
    result = MagicMock(status=200, url=url)
    result.__enter__.return_value = result
    result.headers = {"Content-Length": str(len(data) if length is None else length)}
    result.read.return_value = data
    return result


class Download(unittest.TestCase):
    def setUp(self):
        self.open = self.enterContext(patch("urllib.request.urlopen"))
        self.sleep = self.enterContext(patch("time.sleep"))

    def test_recovery(self):
        dropped = response()
        dropped.read.side_effect = ConnectionResetError()
        good = response()
        self.open.side_effect = [URLError(TimeoutError()), dropped, good]
        self.assertEqual(nav.download(), b"bad")
        self.assertEqual(self.open.call_args_list, [call(nav.URL, timeout=25)] * 3)
        self.assertEqual(self.sleep.call_args_list, [call(2), call(4)])
        good.read.assert_called_once_with(nav.LIMIT + 1)

    def test_http_recovery(self):
        self.open.side_effect = [HTTPError(nav.URL, 503, "", {}, None), response()]
        self.assertEqual(nav.download(), b"bad")
        self.sleep.assert_called_once_with(2)

    def test_permanent_failure(self):
        for error in (URLError("certificate failure"), HTTPError(nav.URL, 404, "", {}, None),
                      HTTPError(nav.URL, 429, "", {}, None),
                      HTTPError(nav.URL, 503, "", {"Retry-After": "60"}, None)):
            with self.subTest(error=error):
                self.open.reset_mock()
                self.open.side_effect = error
                with self.assertRaises(URLError) as raised:
                    nav.download()
                self.assertIs(raised.exception, error)
                self.open.assert_called_once()
                self.sleep.assert_not_called()

    def test_no_publish_on_failure(self):
        for results, error in (([HTTPError(nav.URL, 401, "", {}, None)], HTTPError),
                               ([response(url="https://example.org")], ValueError),
                               ([response(length=4)], ValueError),
                               ([response(b"x" * (nav.LIMIT + 1))], ValueError),
                               ([response()], ValueError)):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as folder:
                out = Path(folder) / "site"
                digest = Path(folder) / "output"
                self.open.reset_mock()
                self.sleep.reset_mock()
                self.open.side_effect = results
                with patch.object(build, "published_snapshot", return_value=b"{}"), patch(
                    "sys.argv", ["build", "--source", "..", "--out", str(out),
                                 "--github-output", str(digest)]
                ), self.assertRaises(error):
                    build.main()
                self.assertEqual(self.open.call_count, len(results))
                self.assertEqual(self.sleep.call_count, len(results) - 1)
                self.assertFalse(out.exists())
                self.assertFalse(digest.exists())

    def test_build_skips_after_transient_failures(self):
        from contextlib import redirect_stdout
        from io import StringIO

        for error in (URLError(TimeoutError()), ConnectionResetError(), RemoteDisconnected(),
                      HTTPError(nav.URL, 503, "", {}, None)):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as folder:
                out = Path(folder) / "site"
                digest = Path(folder) / "output"
                self.open.reset_mock()
                self.open.side_effect = [error] * 3
                log = StringIO()
                with patch.object(build, "published_snapshot", return_value=b"{}"), patch(
                    "sys.argv", ["build", "--source", "..", "--out", str(out),
                                 "--github-output", str(digest)]
                ), redirect_stdout(log):
                    build.main()
                self.assertEqual(self.open.call_count, 3)
                self.assertIn("::notice::BKG NAV unavailable", log.getvalue())
                self.assertFalse(out.exists())
                self.assertFalse(digest.exists())

    def test_build_stages_new_snapshot(self):
        source = Path(__file__).resolve().parents[2]
        published = (source / "latest.json").read_bytes()
        new = json.loads(published)
        current = json.loads(published)
        current["generation"] -= 1
        current["fetched"] -= 1
        current["expires"] -= 1
        self.open.return_value = response()
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "site"
            digest = Path(folder) / "output"
            with patch.object(build, "published_snapshot", return_value=nav.encode(current)), patch(
                "sys.argv", ["build", "--source", str(source), "--out", str(out),
                             "--github-output", str(digest)]
            ), patch.object(build, "snapshot", return_value=new) as snapshot:
                build.main()
            snapshot.assert_called_once()
            self.assertEqual((out / "latest.json").read_bytes(), nav.public_bytes(new))
            self.assertRegex(digest.read_text(), r"^sha256=[0-9a-f]{64}\n$")

    def test_public_validation(self):
        published = (Path(__file__).resolve().parents[2] / "latest.json").read_bytes()
        nav.public_bytes(json.loads(published))
        for field in ("age", "health", "coverage"):
            doc = json.loads(published)
            if field == "age":
                doc["fetched"] = doc["generation"] + nav.HOUR + 1
            elif field == "health":
                doc["satellites"][0]["messages"][0][0][1] = 512
            else:
                doc["satellites"] = doc["satellites"][:59]
            with self.subTest(field=field), self.assertRaises(ValueError):
                nav.public_bytes(doc)

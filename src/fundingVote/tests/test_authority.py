from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import Mock, call, patch
from uuid import uuid4

from authority import Authority, MissingElection, RetryElection
from core import common, protocol
from service import (
    DOWNLOAD_LINK_TYPE, authority as service_authority, local_response, local_server, public_handler,
)
from store import LocalStore


class AuthorityTests(unittest.TestCase):
    def test_prepare_that_crosses_cutoff_reserves_an_expired_election(self):
        with TemporaryDirectory() as temp:
            authority = Authority(LocalStore(temp))
            election = str(uuid4())
            request = {"deadline": 1000}
            with patch("authority.time.time", side_effect=[999, 1000]), patch.object(
                authority, "_prepare_files", return_value=("a" * 64, {"public/election.json": "unpublished"})
            ):
                status = authority.prepare(election, request)
            self.assertEqual(status, {"phase": "expired", "fingerprint": None, "outcome": None})
            self.assertEqual(authority.prepare(election, request), status)
            self.assertEqual(authority.close(election), status)
            with self.assertRaises(MissingElection):
                authority.file(election, "election.json")
            with self.assertRaises(ValueError):
                authority.submit(election, {})
            with self.assertRaisesRegex(ValueError, "already exists"):
                authority.prepare(election, {"deadline": None})

    def test_public_file_link_uses_a_fresh_download_without_redirect(self):
        election = str(uuid4())
        url = "https://votes.example.com/public.json?signature=fixture"
        event = {
            "requestContext": {"http": {"method": "GET"}},
            "rawPath": f"/elections/{election}/files/election.json",
            "rawQueryString": "direct=1",
        }
        with patch("service.authority") as create_authority:
            files = create_authority.return_value.file
            files.return_value = ("application/json", url, None)
            reply = public_handler(event, None)
            self.assertEqual(reply["statusCode"], 200)
            self.assertEqual(reply["headers"]["Content-Type"], DOWNLOAD_LINK_TYPE)
            self.assertEqual(common.loads(reply["body"]), {"url": url})
            self.assertEqual(public_handler({**event, "rawQueryString": ""}, None)["statusCode"], 302)
            files.assert_called_with(election, "election.json")

    def test_local_http_response_uses_safe_content_types(self):
        cases = (
            (200, "application/json", {"title": "Test <vote>"}, False,
             b'{"title":"Test \\u003cvote\\u003e"}'),
            (200, DOWNLOAD_LINK_TYPE, {"url": "https://votes.example.com/file"}, False,
             b'{"url":"https://votes.example.com/file"}'),
            (200, "application/json", b'{ "outcome": "pass" }', True, b'{ "outcome": "pass" }'),
            (200, "application/octet-stream", b"\x00\xff", True, b"\x00\xff"),
            (200, "text/html", b"unexpected response content", False, None),
            (409, "application/json", b"malformed JSON", False, None),
            (200, None, b"untyped response content", False, None),
            (204, None, b"", False, b""),
        )
        for status, content_type, body, attachment, expected in cases:
            with self.subTest(status=status, content_type=content_type):
                start_response = Mock()
                headers = {"Content-Type": content_type} if content_type else {}
                response = local_response(start_response, (status, headers, body), None)
                try:
                    data = b"".join(response)
                finally:
                    if attachment:
                        response.close()
                start_response.assert_called_once()
                result_status, response_headers = start_response.call_args.args
                response_headers = dict(response_headers)
                self.assertEqual(int(result_status.split()[0]), status if expected is not None else 500)
                self.assertEqual(response_headers["X-Content-Type-Options"], "nosniff")
                self.assertEqual(response_headers["Content-Length"], str(len(data)))
                self.assertEqual(response_headers.get("Content-Disposition"), "attachment" if attachment else None)
                if expected is not None:
                    self.assertEqual(response_headers.get("Content-Type"), content_type)
                    self.assertEqual(data, expected)
                else:
                    self.assertEqual(response_headers["Content-Type"], "application/json")
                    self.assertEqual(common.loads(data), {"error": "unexpected response type"})

    def test_local_application_preserves_routing_cors_and_job_authentication(self):
        origin = "http://127.0.0.1:5173"
        settings = {"VOTE_LOCAL_CONTROL_TOKEN": "local-test", "VOTE_LOCAL_ALLOWED_ORIGINS": origin}
        with patch.dict("os.environ", settings), patch("threading.Thread"), patch(
            "wsgiref.simple_server.make_server"
        ) as server, patch("concurrent.futures.ThreadPoolExecutor") as pool, patch("service.endpoint") as endpoint:
            local_server()
            host, _, application = server.call_args.args
            self.assertEqual(host, "127.0.0.1")
            self.assertTrue(server.call_args.kwargs["server_class"].daemon_threads)

            def request(method, target, body=b"", **headers):
                environ = {
                    "REQUEST_METHOD": method, "funding_vote.request_target": target,
                    "CONTENT_LENGTH": str(len(body)), "wsgi.input": BytesIO(body), **headers,
                }
                start_response = Mock()
                data = b"".join(application(environ, start_response))
                status, response_headers = start_response.call_args.args
                return int(status.split()[0]), dict(response_headers), data

            status, headers, data = request("OPTIONS", "/", HTTP_ORIGIN=origin)
            self.assertEqual((status, data), (204, b""))
            self.assertEqual(headers["Access-Control-Allow-Origin"], origin)
            self.assertNotIn("Content-Type", headers)
            location = "https://votes.example.com/ballot?token=fixture"
            endpoint.return_value = (302, {"Location": location}, b"")
            target = "/elections/id/files/election.json?direct=0"
            status, headers, data = request("GET", target, HTTP_ORIGIN="https://others.example.com")
            endpoint.assert_called_once_with("GET", target)
            self.assertEqual((status, headers["Location"], data), (302, location, b""))
            self.assertNotIn("Access-Control-Allow-Origin", headers)

            command = b'{"action":"close","id":"test"}'
            self.assertEqual(request("POST", "/internal/jobs", command)[0], 403)
            self.assertEqual(request("POST", "/internal/jobs", command, CONTENT_LENGTH="bad")[0], 400)
            self.assertEqual(request("POST", "/internal/jobs", command, CONTENT_LENGTH="24577")[0], 413)
            self.assertEqual(request("POST", "/internal/jobs", command, HTTP_X_VOTE_CONTROL="local-test")[0], 202)
            pool.return_value.submit.assert_called_once()
            self.assertEqual(pool.return_value.submit.call_args.args[1], common.loads(command))

    def test_aws_download_signer_uses_the_regional_storage_endpoint(self):
        boto3 = Mock()
        config = Mock()
        endpoint = "https://s3.us-east-2.amazonaws.com"
        with patch.dict("sys.modules", {"boto3": boto3, "botocore.config": config}), patch.dict(
            "os.environ", {
                "VOTE_STATE_TABLE": "test-table",
                "VOTE_FILES_BUCKET": "test-vote-files",
                "VOTE_S3_ENDPOINT": endpoint,
            },
        ):
            store = service_authority.__wrapped__().store
            store.download_url("public/election.json", "application/json")

        config.Config.assert_called_once_with(
            signature_version="s3v4", s3={"addressing_style": "virtual"},
        )
        boto3.client.assert_has_calls([
            call("dynamodb"),
            call("s3", endpoint_url=endpoint, config=config.Config.return_value),
        ])
        store.s3.generate_presigned_url.assert_called_once_with(
            "get_object",
            Params={
                "Bucket": "test-vote-files",
                "Key": "public/election.json",
                "ResponseContentType": "application/json",
                "ResponseCacheControl": "no-store",
            },
            ExpiresIn=120,
        )

    def test_real_receipt_missing_organization_and_one_public_snapshot(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            store = LocalStore(root / "store")
            authority = Authority(store)
            election = str(uuid4())
            wallet = root / "wallet.json"
            registration = root / "registration.json"
            protocol.credential(wallet, registration, "Synthetic Organization")
            setup = {
                "commitments": [common.read(registration)["commitment"]],
                "roster_size": 3,
                "title": "QA funding request",
                "deadline": None,
                "rule": {"numerator": 1, "denominator": 2, "inclusive": False, "zero_pass": False},
                "binding": "00" * 32,
            }
            status = authority.prepare(election, setup)
            fp = status["fingerprint"]
            self.assertEqual(authority.prepare(election, setup), status)
            self.assertEqual(common.loads(authority.file(election, "election.json")[2])["proposal_sha256"], setup["binding"])
            with self.assertRaises(MissingElection):
                authority.file(election, "encoding.pk")
            old_board = authority.file(election, "board.json")[2]
            alternate_wallet = root / "alternate-wallet.json"
            alternate_wallet.write_bytes(wallet.read_bytes())
            with authority.materialize(authority.require(election), (
                "public/election.json", "public/capsule.bin", "public/board.json", "parameters/authorization.pk",
            )) as client:
                reference = protocol.cast(client, fp, wallet, "yes")
                alternate = protocol.cast(client, fp, alternate_wallet, "no")

            commit = store.commit
            same_revision = Barrier(3, timeout=10)

            def contend(election_id, revision, record):
                if revision == 0:
                    same_revision.wait()
                return commit(election_id, revision, record)

            def submit(packet):
                try:
                    return authority.submit(election, packet)
                except ValueError as error:
                    self.assertEqual(str(error), "organization already voted")
                    return None

            with patch.object(store, "commit", side_effect=contend), patch.object(
                protocol, "verify_submission", wraps=protocol.verify_submission
            ) as verify, ThreadPoolExecutor(max_workers=3) as executor:
                yes, duplicate, no = executor.map(submit, (reference, reference, alternate))
            self.assertEqual(verify.call_count, 3)
            self.assertEqual(yes, duplicate)
            self.assertNotEqual(yes is None, no is None)
            accepted, ack, outcome = (reference, yes, "pass") if yes else (alternate, no, "fail")
            self.assertEqual(authority.file(election, "board.json")[2], old_board)

            with ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(lambda _: authority.close(election), range(2)))
            self.assertEqual(results[0], results[1])
            self.assertEqual(results[0]["outcome"], outcome)
            self.assertEqual(authority.submit(election, accepted), ack)
            public = root / "export"
            public.mkdir()
            for filename in common.FILES:
                (public / filename).write_bytes(authority.file(election, filename)[2])
            self.assertEqual(len(common.read(public / "board.json")["rows"]), 3)
            self.assertEqual(protocol.verify(public, fp, receipts=[ack["body"]["receipt"]]), outcome == "pass")

    def test_compare_and_swap_rejects_stale_write(self):
        with TemporaryDirectory() as temp:
            store = LocalStore(temp)
            vote_id = str(uuid4())
            self.assertTrue(store.commit(vote_id, None, {"phase": "open"}))
            self.assertFalse(store.commit(vote_id, None, {"phase": "open"}))
            self.assertTrue(store.commit(vote_id, 0, {"phase": "closing"}))
            self.assertFalse(store.commit(vote_id, 0, {"phase": "open"}))
            self.assertEqual(store.read(vote_id)["phase"], "closing")

    def test_submit_reuses_the_verified_ballot_after_a_write_conflict(self):
        with TemporaryDirectory() as temp:
            store = LocalStore(temp)
            authority = Authority(store)
            election = str(uuid4())
            fingerprint = "a" * 64
            files = {
                name: store.put(election, name, b'{"entries":[]}')
                for name in (
                    "public/election.json", "public/capsule.bin", "public/board.json",
                    "authority/secrets.json", "authority/state.json",
                )
            }
            store.commit(election, None, {
                "phase": "open", "deadline": None, "fingerprint": fingerprint,
                "files": files, "outcome": None,
            })
            ack = {"receipt": "accepted"}
            with (
                patch.object(store, "get", wraps=store.get) as get,
                patch.object(store, "commit", side_effect=[False, True]) as commit,
                patch.object(protocol, "load_intake", return_value=({}, {"signing_key": "fixture"}, {})),
                patch.object(protocol, "verify_submission", return_value={"acknowledgement": ack}) as verify,
                patch.object(protocol, "append_submission", return_value={}) as append,
                patch("authority.time.sleep"),
            ):
                self.assertEqual(authority.submit(election, {"fingerprint": fingerprint}), ack)
            self.assertEqual(verify.call_count, 1)
            self.assertEqual(append.call_count, 2)
            self.assertEqual(commit.call_count, 2)
            self.assertEqual(get.call_count, len(files))

    def test_submit_does_not_attempt_another_write_after_the_retry_budget(self):
        fingerprint = "a" * 64
        record = {
            "phase": "open", "deadline": None, "fingerprint": fingerprint, "revision": 0,
            "files": {"authority/state.json": "original-state"},
        }
        store = Mock()
        store.read.return_value = record
        store.get.return_value = b'{"entries":[]}'
        store.commit.return_value = False
        authority = Authority(store)
        with (
            patch.object(authority, "materialize", return_value=nullcontext(Path("unused"))),
            patch.object(protocol, "load_intake", return_value=({}, {"signing_key": "fixture"}, {})),
            patch.object(protocol, "verify_submission", return_value={}) as verify,
            patch.object(protocol, "append_submission", return_value={}),
            patch("authority.time.monotonic", side_effect=[0, 0, 0, 13, 13]),
            patch("authority.time.sleep"),
            self.assertRaises(RetryElection),
        ):
            authority.submit(str(uuid4()), {"fingerprint": fingerprint})
        self.assertEqual(verify.call_count, 1)
        self.assertEqual(store.commit.call_count, 1)
        self.assertEqual(store.put.call_count, 1)

    def test_close_records_when_voting_stops_and_keeps_that_time_on_retry(self):
        cases = [
            (None, 1000.25, "1970-01-01T00:16:40.250Z"),
            (1005, 1000.25, "1970-01-01T00:16:40.250Z"),
            (1005, 1010, "1970-01-01T00:16:45.000Z"),
        ]
        for deadline, now, expected in cases:
            with self.subTest(deadline=deadline, now=now), TemporaryDirectory() as temp:
                store = LocalStore(temp)
                authority = Authority(store)
                election = str(uuid4())
                store.commit(election, None, {
                    "phase": "open", "deadline": deadline, "fingerprint": "a" * 64,
                    "files": {}, "outcome": None,
                })
                with (
                    patch.object(authority, "materialize", return_value=nullcontext(Path(temp))),
                    patch.object(authority, "save", return_value={}),
                    patch.object(protocol, "close", side_effect=OSError) as close,
                    patch.object(protocol, "tally", return_value=True),
                ):
                    with patch("authority.time.time", return_value=now), self.assertRaises(OSError):
                        authority.close(election)
                    status = authority.status(authority.require(election))
                    self.assertEqual(status["phase"], "closing")
                    self.assertEqual(status["closed_at"], expected)

                    close.side_effect = None
                    with patch("authority.time.time", return_value=2000):
                        result = authority.close(election)
                        self.assertEqual(result["phase"], "tallied")
                        self.assertEqual(result["closed_at"], expected)
                        self.assertEqual(authority.close(election), result)

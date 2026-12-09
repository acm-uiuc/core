"""DynamoDB/S3-backed ballot ingress and private SQS lifecycle worker."""
import base64
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from urllib.parse import parse_qs, urlsplit

from authority import Authority, MissingElection, RetryElection
from core import common
from store import AwsStore, LocalStore

MAX_REQUEST = 24_576
DOWNLOAD_LINK_TYPE = "application/vnd.acm.funding-vote-link+json"


@lru_cache
def authority():
    if os.getenv("VOTE_STATE_TABLE"):
        return Authority(AwsStore(os.environ["VOTE_STATE_TABLE"], os.environ["VOTE_FILES_BUCKET"]))
    return Authority(LocalStore(os.getenv("VOTE_LOCAL_DATA", ".local-votes")))


def respond(code, value, **headers):
    return code, {"Content-Type": "application/json", "Cache-Control": "no-store", **headers}, common.canonical(value)


def endpoint(method, path, body=b""):
    address = urlsplit(path)
    pieces = address.path.strip("/").split("/")
    if len(pieces) < 2 or pieces[0] != "elections":
        return respond(404, {"error": "not found"})
    engine = authority()
    election = pieces[1]
    try:
        if method == "GET" and len(pieces) == 2:
            return respond(200, engine.status(engine.require(election)))
        if method == "GET" and len(pieces) == 4 and pieces[2] == "files":
            content_type, url, data = engine.file(election, pieces[3])
            if url:
                if parse_qs(address.query).get("direct") == ["1"]:
                    return 200, {"Content-Type": DOWNLOAD_LINK_TYPE, "Cache-Control": "no-store"}, common.canonical({"url": url})
                return 302, {"Location": url, "Cache-Control": "no-store"}, b""
            return 200, {"Content-Type": content_type, "Cache-Control": "no-store"}, data
        if method == "POST" and pieces[2:] == ["ballots"]:
            if len(body) > MAX_REQUEST:
                return respond(413, {"error": "ballot is too large"})
            return respond(200, engine.submit(election, common.loads(body)))
        return respond(404, {"error": "not found"})
    except MissingElection:
        return respond(404, {"error": "not found"})
    except RetryElection:
        return respond(503, {"error": "retry the same sealed ballot"})
    except ValueError:
        return respond(409, {"error": "ballot rejected or voting closed"})


def public_handler(event, _context):
    method = event["requestContext"]["http"]["method"]
    encoded = event.get("body") or ""
    if len(encoded) > 4 * MAX_REQUEST // 3 + 4:
        code, headers, data = respond(413, {"error": "ballot is too large"})
    else:
        body = base64.b64decode(encoded) if event.get("isBase64Encoded") else encoded.encode()
        path = event["rawPath"]
        if event.get("rawQueryString"):
            path += "?" + event["rawQueryString"]
        code, headers, data = endpoint(method, path, body)
    binary = headers.get("Content-Type") == "application/octet-stream"
    return {
        "statusCode": code, "headers": headers, "isBase64Encoded": binary,
        "body": base64.b64encode(data).decode() if binary else data.decode(),
    }


def job(command):
    engine = authority()
    if command["action"] == "prepare":
        return engine.prepare(command["id"], command["request"])
    if command["action"] == "close":
        return engine.close(command["id"])
    raise ValueError("unknown job")


def worker_handler(event, _context):
    if "Records" in event:
        failures = []
        for record in event["Records"]:
            try:
                job(common.loads(record["body"]))
            except (KeyError, ValueError, RuntimeError, OSError):
                # SQS retries the message. Avoid logging credentials, packets or storage paths.
                failures.append({"itemIdentifier": record["messageId"]})
        return {"batchItemFailures": failures}

    from time import time
    import boto3
    sqs = boto3.client("sqs")
    for identifier in authority().store.due(int(time())):
        sqs.send_message(
            QueueUrl=os.environ["VOTE_JOBS_QUEUE"],
            MessageBody=json.dumps({"action": "close", "id": identifier}),
        )
    return {}


def local_server():
    from concurrent.futures import ThreadPoolExecutor
    from threading import Thread
    from time import sleep, time
    from hmac import compare_digest
    from sys import stderr

    token = os.environ["VOTE_LOCAL_CONTROL_TOKEN"]
    origins = set(os.getenv(
        "VOTE_LOCAL_ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
    ).split(","))
    control = ThreadPoolExecutor(max_workers=2)

    def run_job(command):
        try:
            job(command)
        except Exception:
            print("Voting lifecycle job failed; check its configuration and retry.", file=stderr)

    def scheduled():
        while True:
            for identifier in authority().store.due(int(time())):
                run_job({"action": "close", "id": identifier})
            sleep(2)

    Thread(target=scheduled, daemon=True).start()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def answer(self, code, headers, data):
            self.send_response(code)
            origin = self.headers.get("Origin")
            if origin in origins:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
            for name, value in headers.items():
                self.send_header(name, str(value))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self):
            self.answer(204, {}, b"")

        def do_GET(self):
            self.answer(*endpoint("GET", self.path))

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 <= length <= MAX_REQUEST:
                self.answer(*respond(413, {"error": "body is too large"}))
                return
            body = self.rfile.read(length)
            if self.path == "/internal/jobs":
                provided = self.headers.get("X-Vote-Control", "")
                if not token or not compare_digest(token, provided):
                    self.answer(*respond(403, {"error": "forbidden"}))
                    return
                try:
                    command = common.loads(body)
                except ValueError:
                    self.answer(*respond(400, {"error": "invalid job"}))
                    return
                control.submit(run_job, command)
                self.answer(*respond(202, {"accepted": True}))
                return
            self.answer(*endpoint("POST", self.path, body))

    ThreadingHTTPServer(("127.0.0.1", int(os.getenv("VOTE_PORT", "8790"))), Handler).serve_forever()


if __name__ == "__main__":
    local_server()

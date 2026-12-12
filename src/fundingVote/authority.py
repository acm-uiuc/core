"""The receipt and final board are returned only after winning the durable CAS."""
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
import random
import re
import tempfile
import time

from core import common, native, protocol

FILES = {
    "election.json": "public/election.json",
    "capsule.bin": "public/capsule.bin",
    "board.json": "public/board.json",
    "result.json": "public/result.json",
    "authorization.pk": "parameters/authorization.pk",
}
STATIC = tuple(path for name, path in FILES.items() if name != "result.json") + (
    "parameters/encoding.pk", "authority/secrets.json", "authority/state.json",
)
INTAKE_FILES = (
    "public/election.json", "public/capsule.bin", "public/board.json",
    "authority/secrets.json", "authority/state.json",
)
IDENTIFIER = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SUBMISSION_RETRY_SECONDS = 12


def _require_open(record):
    deadline = record["deadline"]
    common.require(
        record["phase"] == "open" and (deadline is None or time.time() < deadline),
        "voting closed or deadline passed",
    )


class MissingElection(ValueError):
    pass


class RetryElection(RuntimeError):
    pass


class Authority:
    def __init__(self, store):
        self.store = store

    def read(self, election):
        if not isinstance(election, str) or not IDENTIFIER.fullmatch(election):
            raise MissingElection("election not found")
        return self.store.read(election)

    def require(self, election):
        record = self.read(election)
        if record is None:
            raise MissingElection("election not found")
        return record

    @staticmethod
    def status(record):
        status = {name: record[name] for name in ("phase", "fingerprint", "outcome")}
        if "closed_at" in record:
            status["closed_at"] = record["closed_at"]
        return status

    def save(self, election, root, paths):
        return {path: self.store.put(election, path, (root / path).read_bytes()) for path in paths}

    @contextmanager
    def materialize(self, record, paths, *, loaded=None):
        loaded = loaded or {}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name in paths:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                key = record["files"][name]
                path.write_bytes(loaded[key] if key in loaded else self.store.get(key))
            state_file = root / "authority/state.json"
            if state_file.is_file():
                (root / "authority/checkpoint.json").write_bytes(state_file.read_bytes())
            yield root

    def prepare(self, election, request):
        requested = common.digest(request)
        current = self.read(election)
        if current is not None:
            common.require(current["request"] == requested, "election already exists")
            return self.status(current)

        deadline = request["deadline"]
        if deadline is not None:
            common.integer(deadline, 1, 253402300799)

        def past_cutoff():
            return deadline is not None and time.time() >= deadline

        # Both outcomes compete for the same first write. An expired record has
        # no fingerprint or files and prevents delayed jobs opening this ID.
        record = {
            "phase": "expired", "deadline": deadline, "fingerprint": None,
            "request": requested, "files": {}, "outcome": None,
        }
        if not past_cutoff():
            try:
                fingerprint, files = self._prepare_files(election, request)
            except ValueError:
                if not past_cutoff():
                    raise
            else:
                if not past_cutoff():
                    record.update(phase="open", fingerprint=fingerprint, files=files)
        if self.store.commit(election, None, record):
            return self.status(record)
        existing = self.require(election)
        common.require(existing["request"] == requested, "election already exists")
        return self.status(existing)

    def _prepare_files(self, election, request):
        commitments = request["commitments"].copy()
        count = request["roster_size"]
        common.integer(count, 1, common.MAX_ORGANIZATIONS)
        common.require(len(commitments) <= count, "roster mismatch")
        for _ in range(count - len(commitments)):
            # A uniform field element occupies the slot without provisioning a wallet.
            commitments.append(native.call({"op": "unused_credential"})["credential"])
        registrations = [
            {"organization": str(i), "commitment": commitment}
            for i, commitment in enumerate(commitments)
        ]

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "work"
            result = protocol.setup(
                root, registrations, request["rule"], request["title"], request["deadline"], request["binding"],
            )
            return result["fingerprint"], self.save(election, root, STATIC)

    def submit(self, election, packet):
        record = self.require(election)
        common.require(record["phase"] != "expired", "voting never opened")
        fp = record["fingerprint"]
        common.require(
            isinstance(packet, dict) and packet.get("fingerprint") == fp,
            "wrong election fingerprint",
        )
        envelope = common.digest(packet)
        state_key = record["files"]["authority/state.json"]
        state_bytes = self.store.get(state_key)
        ack = protocol.acknowledgement(common.loads(state_bytes), envelope)
        if ack is not None:
            return ack
        _require_open(record)

        with self.materialize(record, INTAKE_FILES, loaded={state_key: state_bytes}) as root:
            manifest, private, state = protocol.load_intake(root, fp)
            entry = protocol.verify_submission(manifest, private, state, packet, envelope)
            signing_key = private["signing_key"]
            del private

        # Proof verification is independent of the accepted ballot sequence.
        # Re-read the head after verification and retry only the signed append.
        retry_until = time.monotonic() + SUBMISSION_RETRY_SECONDS
        backoff = 0.02
        while True:
            record = self.require(election)
            common.require(record["fingerprint"] == fp, "wrong election fingerprint")
            latest_key = record["files"]["authority/state.json"]
            state_changed = latest_key != state_key
            if state_changed:
                state = common.loads(self.store.get(latest_key))
                ack = protocol.acknowledgement(state, envelope)
                if ack is not None:
                    return ack
            _require_open(record)
            if time.monotonic() >= retry_until:
                raise RetryElection("could not save vote; retry the same sealed packet")
            if state_changed:
                protocol.check_state(manifest, state, fp)
                state_key = latest_key
            deadline = record["deadline"]
            candidate = protocol.append_submission(manifest, state, entry, signing_key)
            candidate_key = self.store.put(
                election, "authority/state.json", common.canonical(candidate),
            )
            if (deadline is not None and time.time() >= deadline) or time.monotonic() >= retry_until:
                # An identical concurrent request may already have saved this ballot.
                continue
            updated = {
                **record,
                "files": {**record["files"], "authority/state.json": candidate_key},
            }
            if self.store.commit(election, record["revision"], updated):
                return entry["acknowledgement"]

            delay = random.uniform(backoff / 2, backoff)
            if deadline is not None:
                delay = min(delay, max(0, deadline - time.time()))
            time.sleep(max(0, min(delay, retry_until - time.monotonic())))
            backoff = min(backoff * 2, 0.4)

    def close(self, election):
        for _ in range(12):
            record = self.require(election)
            if record["phase"] in ("expired", "tallied"):
                return self.status(record)
            if record["phase"] == "open":
                closed_at = time.time()
                if record["deadline"] is not None:
                    closed_at = min(closed_at, record["deadline"])
                closed_at_iso = datetime.fromtimestamp(closed_at, timezone.utc).isoformat(
                    timespec="milliseconds"
                ).replace("+00:00", "Z")
                closing = {
                    **record,
                    "phase": "closing",
                    "closed_at": closed_at_iso,
                }
                if not self.store.commit(election, record["revision"], closing):
                    continue
                record = self.require(election)
                if record["phase"] == "tallied":
                    return self.status(record)

            with self.materialize(record, STATIC) as root:
                fp = record["fingerprint"]
                protocol.close(root, fp)
                passed = protocol.tally(root / "public", fp)
                changed = self.save(election, root, ("authority/state.json", "public/board.json", "public/result.json"))

            updated = {
                **record, "phase": "tallied", "files": {**record["files"], **changed},
                "outcome": "pass" if passed else "fail",
            }
            if self.store.commit(election, record["revision"], updated):
                return self.status(updated)
        raise RetryElection("could not publish election; retry the close job")

    def file(self, election, name):
        record = self.require(election)
        path = FILES.get(name)
        if path is None or path not in record["files"]:
            raise MissingElection("file not available")
        content_type = "application/json" if name.endswith(".json") else "application/octet-stream"
        key = record["files"][path]
        url = self.store.download_url(key, content_type)
        return content_type, url, None if url else self.store.get(key)

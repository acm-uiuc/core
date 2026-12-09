"""Atomic election head with immutable files, backed by SQLite locally or AWS."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
from uuid import uuid4

from core.common import child_path


class LocalStore:
    def __init__(self, directory):
        self.directory = Path(directory).resolve()
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.database = child_path(self.directory, "elections.sqlite")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS elections (id TEXT PRIMARY KEY, revision INTEGER, data TEXT)")

    def read(self, election):
        with closing(sqlite3.connect(self.database)) as db, db:
            row = db.execute("SELECT data FROM elections WHERE id=?", (election,)).fetchone()
        return json.loads(row[0]) if row else None

    def commit(self, election, previous, record):
        revision = 0 if previous is None else previous + 1
        data = json.dumps({**record, "revision": revision})
        with closing(sqlite3.connect(self.database)) as db, db:
            if previous is None:
                result = db.execute("INSERT OR IGNORE INTO elections VALUES (?, ?, ?)", (election, revision, data))
            else:
                result = db.execute(
                    "UPDATE elections SET revision=?, data=? WHERE id=? AND revision=?",
                    (revision, data, election, previous),
                )
            return result.rowcount == 1

    def put(self, election, name, data):
        key = f"{election}/{uuid4().hex}/{name}"
        path = child_path(self.directory, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        return key

    def get(self, key):
        return child_path(self.directory, key).read_bytes()

    def download_url(self, key, content_type):
        return None

    def due(self, now):
        with closing(sqlite3.connect(self.database)) as db, db:
            entries = db.execute("SELECT id, data FROM elections").fetchall()
        return [identifier for identifier, data in entries if is_due(json.loads(data), now)]


def is_due(record, now):
    return record["phase"] == "closing" or (
        record["phase"] == "open" and record["deadline"] is not None and record["deadline"] <= now
    )


class AwsStore:
    def __init__(self, table, bucket, s3_endpoint):
        import boto3
        from botocore.config import Config

        self.dynamo = boto3.client("dynamodb")
        # Sign the regional URL directly; browsers reject a redirected download.
        self.s3 = boto3.client(
            "s3", endpoint_url=s3_endpoint,
            config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
        )
        self.table = table
        self.bucket = bucket

    def read(self, election):
        response = self.dynamo.get_item(
            TableName=self.table, Key={"id": {"S": election}}, ConsistentRead=True,
        )
        item = response.get("Item")
        return json.loads(item["data"]["S"]) if item else None

    def commit(self, election, previous, record):
        revision = 0 if previous is None else previous + 1
        item = {
            "id": {"S": election},
            "revision": {"N": str(revision)},
            "phase": {"S": record["phase"]},
            "data": {"S": json.dumps({**record, "revision": revision})},
        }
        if record["deadline"] is not None:
            item["deadline"] = {"N": str(record["deadline"])}
        args = {"ConditionExpression": "attribute_not_exists(id)"}
        if previous is not None:
            args = {
                "ConditionExpression": "revision = :previous",
                "ExpressionAttributeValues": {":previous": {"N": str(previous)}},
            }
        try:
            self.dynamo.put_item(TableName=self.table, Item=item, **args)
        except self.dynamo.exceptions.ConditionalCheckFailedException:
            return False
        return True

    def put(self, election, name, data):
        key = f"{election}/{uuid4().hex}/{name}"
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data, IfNoneMatch="*")
        return key

    def get(self, key):
        stream = self.s3.get_object(Bucket=self.bucket, Key=key)["Body"]
        with stream:
            return stream.read()

    def download_url(self, key, content_type):
        return self.s3.generate_presigned_url("get_object", Params={
            "Bucket": self.bucket, "Key": key, "ResponseContentType": content_type,
            "ResponseCacheControl": "no-store",
        }, ExpiresIn=120)

    def due(self, now):
        args = {
            "TableName": self.table,
            "ProjectionExpression": "id",
            "FilterExpression": "#phase = :closing OR (#phase = :open AND deadline <= :now)",
            "ExpressionAttributeNames": {"#phase": "phase"},
            "ExpressionAttributeValues": {
                ":closing": {"S": "closing"}, ":open": {"S": "open"}, ":now": {"N": str(now)},
            },
        }
        result = []
        while True:
            response = self.dynamo.scan(**args)
            result.extend(item["id"]["S"] for item in response["Items"])
            if "LastEvaluatedKey" not in response:
                return result
            args["ExclusiveStartKey"] = response["LastEvaluatedKey"]

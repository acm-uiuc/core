"""Dispatch one local authority request for the JavaScript interoperability check."""
import base64
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from service import encode_response, endpoint, job


if __name__ == "__main__":
    request = json.load(sys.stdin)
    if "command" in request:
        print(json.dumps(job(request["command"])))
    else:
        status, headers, body = endpoint(
            request["method"],
            request["path"],
            request.get("body", "").encode(),
        )
        print(json.dumps([status, headers, base64.b64encode(encode_response(body)).decode()]))

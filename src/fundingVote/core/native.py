"""Build local proof code with locked dependencies; cache no private material."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT=Path(__file__).resolve().parents[1]


def cargo(command,*args):
    compiler=shutil.which('cargo')
    if not compiler:raise ValueError('Rust and Cargo are required. Install the stable toolchain from https://rustup.rs/')
    return [compiler,command,'--release','--locked','--manifest-path',str(ROOT/'Cargo.toml'),
            '--target-dir',str(ROOT/'build/cargo'),*args]


def build():
    packaged = os.environ.get("FUNDING_VOTE_NATIVE_BINARY")
    if packaged:
        return Path(packaged)
    sources=[ROOT/name for name in ('Cargo.toml','Cargo.lock','core/native.py','core/native.rs','core/lib.rs','core/engine.rs','core/crypto.rs','core/model.rs','core/circuit.rs','core/garble.rs')]
    digest=hashlib.sha256(b''.join(p.read_bytes() for p in sources)).hexdigest()
    folder=ROOT/'build';folder.mkdir(exist_ok=True)
    binary=folder/'voting-core';marker=binary.with_suffix('.sha256')
    with (folder/'.build.lock').open('a') as handle:
        fcntl.flock(handle,fcntl.LOCK_EX)
        if binary.exists() and marker.exists() and marker.read_text()==digest:return binary
        result=subprocess.run(cargo('build','--bin','voting-core'),capture_output=True,text=True,cwd=ROOT)
        if result.returncode:raise RuntimeError(result.stderr.strip() or 'Rust build failed')
        fd,name=tempfile.mkstemp(prefix='.compile-',dir=folder);os.close(fd)
        try:
            shutil.copyfile(folder/'cargo/release/voting-core',name);os.chmod(name,0o700)
            os.replace(name,binary);marker.write_text(digest)
        finally:
            if os.path.exists(name):os.unlink(name)
    return binary


def call(request):
    result=subprocess.run([str(build())],input=json.dumps(request,separators=(',',':')),capture_output=True,text=True)
    if result.returncode:raise ValueError(result.stderr.strip() or 'native verification failed')
    return json.loads(result.stdout)

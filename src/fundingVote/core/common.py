"""Canonical I/O, validation and shared protocol fields."""
from contextlib import contextmanager
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import tempfile

FILES=('election.json','capsule.bin','board.json','result.json')
NATIVE_SLOT=('slot','choice_commits')
BALLOT_FIELDS=('nullifier','c1','c2','authorization_proof')
ROW=('slot',*BALLOT_FIELDS,'input_labels','encoding_proof')
NATIVE_STATEMENT='acm-voting-private-input-v4'
MAX_FILE=128_000_000
MAX_CAPSULE=3_000_000
MAX_ORGANIZATIONS=64


def canonical(value):return json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False).encode()
def digest(value):return sha256(canonical(value)).hexdigest()
def require(condition,message):
    if not condition:raise ValueError(message)
def exact(value,keys):require(type(value)is dict and set(value)==set(keys),'unexpected object fields')
def integer(value,low,high):require(type(value)is int and low<=value<=high,'integer out of range')


def loads(raw):
    def pairs(items):
        obj={}
        for k,v in items:
            if k in obj:raise ValueError('duplicate JSON key')
            obj[k]=v
        return obj
    def invalid(value):raise ValueError('nonfinite number')
    return json.loads(raw,object_pairs_hook=pairs,parse_constant=invalid)


def child_path(directory, *parts):
    """Resolve an internal file path and keep it inside its storage directory."""
    root = Path(directory)
    if any(Path(part).is_absolute() for part in parts):
        raise ValueError('expected a relative storage path')
    path = root.joinpath(*parts)
    if root.resolve() not in path.resolve().parents:
        raise ValueError('file is outside the storage directory')
    return path


def read(path):
    path=Path(path);require(path.stat().st_size<=MAX_FILE,'file too large');return loads(path.read_bytes())


def write(path,value,private=False,replace=False):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    require(replace or not path.exists(),'refusing to overwrite existing file')
    fd,name=tempfile.mkstemp(prefix='.atomic-',dir=path.parent)
    try:
        os.fchmod(fd,0o600 if private else 0o644)
        with os.fdopen(fd,'wb') as f:f.write(canonical(value));f.flush();os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        if os.path.exists(name):os.unlink(name)


@contextmanager
def lock(folder):
    path=child_path(folder, '.lock');path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('a+b') as f:
        fcntl.flock(f,fcntl.LOCK_EX)
        try:yield
        finally:fcntl.flock(f,fcntl.LOCK_UN)


def public_dir(root):
    root=Path(root);public=child_path(root, 'public');return public if public.is_dir() else root


def receipt(fingerprint,ballot):
    # Same receipt function for every final row; no source or slot information.
    return digest(['ACM-V4-RECEIPT',fingerprint,*[ballot[k] for k in ('nullifier','c1','c2')]])


def unhex(value,size=None):
    if not isinstance(value,str): raise ValueError('hex string required')
    try: raw=bytes.fromhex(value)
    except ValueError: raise ValueError('invalid hex') from None
    if value!=raw.hex() or (size is not None and len(raw)!=size):
        raise ValueError('noncanonical or wrong-length hex')
    return raw

def xor(left,right):
    require(len(left)==len(right),'equal-length buffers required')
    value=int.from_bytes(left,'little')^int.from_bytes(right,'little')
    return value.to_bytes(len(left),'little')

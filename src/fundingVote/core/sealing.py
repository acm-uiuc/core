"""Fixed-suite sealed submissions and Ed25519 certificates, via pyca/cryptography.

RSA-3072 OAEP/SHA256 wraps a fresh AES-256 key for each packet. AES-GCM binds
the entire header as AAD; no algorithm negotiation or plaintext fallback exists.
An encrypted late packet therefore does not expose alternative GC input labels.
"""
import secrets

from cryptography.exceptions import InvalidSignature, InvalidTag, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization as ser
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .common import canonical, exact, require, unhex

SUITE='acm-sealed-rsa3072-oaep-sha256-aes256gcm-v1'
SIGN=b'ACM-VOTING-V4-SIGN\0'


def keys():
    signing=ed25519.Ed25519PrivateKey.generate()
    intake=rsa.generate_private_key(public_exponent=65537,key_size=3072)
    private={'signing_key':signing.private_bytes_raw().hex(),
             'intake_key':intake.private_bytes(ser.Encoding.DER,ser.PrivateFormat.PKCS8,ser.NoEncryption()).hex()}
    public={'signing_key':signing.public_key().public_bytes_raw().hex(),
            'intake_key':intake.public_key().public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo).hex()}
    return private,public


def sign(private,body):
    key=ed25519.Ed25519PrivateKey.from_private_bytes(unhex(private,32))
    return key.sign(SIGN+canonical(body)).hex()


def verify(public,body,signature):
    try:
        ed25519.Ed25519PublicKey.from_public_bytes(unhex(public,32)).verify(unhex(signature,64),SIGN+canonical(body))
    except InvalidSignature:
        raise ValueError('invalid authority signature') from None


def oaep(context):
    return padding.OAEP(mgf=padding.MGF1(hashes.SHA256()),algorithm=hashes.SHA256(),label=context)


def public_key(encoded):
    key=ser.load_der_public_key(unhex(encoded))
    require(isinstance(key,rsa.RSAPublicKey) and key.key_size==3072 and key.public_numbers().e==65537,'invalid intake public key')
    require(key.public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo).hex()==encoded,'noncanonical intake key')
    return key


def seal(public,fingerprint,receipt,ballot):
    context=canonical([SUITE,fingerprint,receipt])
    key=AESGCM.generate_key(bit_length=256);nonce=secrets.token_bytes(12)
    wrapped=public_key(public).encrypt(key,oaep(context)).hex()
    header={'suite':SUITE,'fingerprint':fingerprint,'receipt':receipt,'wrapped_key':wrapped,'nonce':nonce.hex()}
    ciphertext=AESGCM(key).encrypt(nonce,canonical({'fingerprint':fingerprint,'ballot':ballot}),canonical(header)).hex()
    return {**header,'ciphertext':ciphertext}


def check_packet(packet,fingerprint):
    exact(packet,('suite','fingerprint','receipt','wrapped_key','nonce','ciphertext'))
    require(packet['suite']==SUITE and packet['fingerprint']==fingerprint,'wrong sealed submission context')
    unhex(packet['receipt'],32);unhex(packet['wrapped_key'],384);unhex(packet['nonce'],12)
    require(type(packet['ciphertext']) is str and 32<=len(packet['ciphertext'])<=16384,'invalid encrypted submission size')
    unhex(packet['ciphertext'])


def open_packet(private,expected_public,packet,fingerprint):
    check_packet(packet,fingerprint)
    try:
        key=ser.load_der_private_key(unhex(private),password=None)
        require(isinstance(key,rsa.RSAPrivateKey) and key.key_size==3072,'invalid intake private key')
        require(key.public_key().public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo).hex()==expected_public,'intake key mismatch')
        context=canonical([SUITE,fingerprint,packet['receipt']])
        aes=key.decrypt(unhex(packet['wrapped_key'],384),oaep(context))
        require(len(aes)==32,'invalid content key')
        header={k:v for k,v in packet.items() if k!='ciphertext'}
        return AESGCM(aes).decrypt(unhex(packet['nonce'],12),unhex(packet['ciphertext']),canonical(header))
    except (ValueError,InvalidTag,TypeError,UnsupportedAlgorithm):
        # Never echo decrypted fields or distinguish padding/tag/parser failures.
        raise ValueError('encrypted submission rejected') from None

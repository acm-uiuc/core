//! Small native primitives shared by the circuits and the command-line protocol.
use anyhow::{ensure, Result};
use ark_bls12_381::Bls12_381;
use ark_crypto_primitives::sponge::{
    poseidon::{find_poseidon_ark_and_mds, PoseidonConfig, PoseidonSponge},
    CryptographicSponge,
};
use ark_ec::{CurveGroup, PrimeGroup};
use ark_ff::{PrimeField, UniformRand, Zero};
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize};
use rand::rngs::OsRng;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

pub type Field = ark_bls12_381::Fr;
pub type Scalar = ark_ed_on_bls12_381::Fr;
pub type Point = ark_ed_on_bls12_381::EdwardsProjective;
pub type Proof = ark_groth16::Proof<Bls12_381>;
pub type ProvingKey = ark_groth16::ProvingKey<Bls12_381>;
pub type VerifyingKey = ark_groth16::VerifyingKey<Bls12_381>;
pub type Snark = ark_groth16::Groth16<Bls12_381>;

pub const CREDENTIAL_DOMAIN: u64 = 1;
pub const NULLIFIER_DOMAIN: u64 = 2;

pub fn poseidon_config() -> &'static PoseidonConfig<Field> {
    static CONFIG: OnceLock<PoseidonConfig<Field>> = OnceLock::new();
    CONFIG.get_or_init(|| {
        // Same modulus and rate-2 parameters as ark-crypto-primitives 0.5
        // src/sponge/test.rs: alpha=17, RF=8, RP=31, skip_matrices=0.
        let (ark, mds) =
            find_poseidon_ark_and_mds::<Field>(Field::MODULUS_BIT_SIZE as u64, 2, 8, 31, 0);
        PoseidonConfig::new(8, 31, 17, mds, ark, 2, 1)
    })
}

pub fn hash_fields(values: &[Field]) -> Field {
    let mut sponge = PoseidonSponge::new(poseidon_config());
    sponge.absorb(&values.to_vec());
    sponge.squeeze_field_elements(1)[0]
}

pub fn credential(secret: Field) -> Field {
    hash_fields(&[Field::from(CREDENTIAL_DOMAIN), secret])
}

pub fn nullifier(context: Field, secret: Field) -> Field {
    hash_fields(&[Field::from(NULLIFIER_DOMAIN), context, secret])
}

pub fn random_field() -> Field {
    loop {
        let value = Field::rand(&mut OsRng);
        if !value.is_zero() {
            return value;
        }
    }
}

pub fn random_scalar() -> Scalar {
    loop {
        let value = Scalar::rand(&mut OsRng);
        if !value.is_zero() {
            return value;
        }
    }
}

pub fn encode<T: CanonicalSerialize>(value: &T) -> String {
    hex::encode(to_bytes(value))
}

pub fn to_bytes<T: CanonicalSerialize>(value: &T) -> Vec<u8> {
    let mut bytes = Vec::new();
    value
        .serialize_compressed(&mut bytes)
        .expect("Vec serialization");
    bytes
}

pub fn from_bytes<T: CanonicalDeserialize>(bytes: &[u8]) -> Result<T> {
    let mut remaining = bytes;
    // Validation includes curve/subgroup checks for externally supplied points.
    let value = T::deserialize_compressed(&mut remaining)?;
    ensure!(remaining.is_empty(), "unexpected trailing bytes");
    Ok(value)
}

pub fn decode<T: CanonicalDeserialize + CanonicalSerialize>(text: &str) -> Result<T> {
    let value = from_bytes(&hex::decode(text)?)?;
    ensure!(encode(&value) == text, "non-canonical encoding");
    Ok(value)
}

pub fn context(bytes: &[u8]) -> Field {
    Field::from_le_bytes_mod_order(&Sha256::digest(bytes))
}

pub fn coordinates(point: Point) -> [Field; 2] {
    let p = point.into_affine();
    [p.x, p.y]
}

pub fn encrypt(public_key: Point, code: u64, randomness: Scalar) -> (Point, Point) {
    let generator = Point::generator();
    (
        generator * randomness,
        public_key * randomness + generator * Scalar::from(code),
    )
}

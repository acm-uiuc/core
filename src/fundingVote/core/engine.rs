//! Native input proofs for voting. No ballot-decryption secret exists.
//! Public-input reconstruction uses ONLY the authenticated manifest's slot data.
use crate::{crypto::*, garble, model};
use model::{Spec, Wallet};
use anyhow::{bail, ensure, Result};
use ark_crypto_primitives::sponge::{constraints::CryptographicSpongeVar, poseidon::constraints::PoseidonSpongeVar};
use ark_ec::{AffineRepr, PrimeGroup};
use ark_ed_on_bls12_381::{constraints::EdwardsVar, EdwardsAffine};
use ark_ff::{BigInteger, PrimeField, Zero};
use ark_r1cs_std::{alloc::AllocVar, boolean::Boolean, fields::fp::FpVar, prelude::*};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystem, ConstraintSystemRef, SynthesisError};
use ark_snark::SNARK;
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashSet;

type Label=[Field;2];
const PK_UNCOMPRESSED: &[u8] = b"ACM-NI-PK-U1\0";
fn encode_proving_key(key: &ProvingKey) -> Result<String> {
    let mut bytes = PK_UNCOMPRESSED.to_vec();
    key.serialize_uncompressed(&mut bytes)?;
    Ok(hex::encode(bytes))
}
fn decode_proving_key(text: &str) -> Result<ProvingKey> {
    decode_proving_key_with_hash(text, None)
}

fn decode_proving_key_with_hash(text: &str, expected_hash: Option<&str>) -> Result<ProvingKey> {
    let bytes = hex::decode(text)?;
    if let Some(expected) = expected_hash {
        ensure!(hex::encode(Sha256::digest(&bytes)) == expected, "The browser received the wrong proving key.");
    }
    let mut remaining = bytes.strip_prefix(PK_UNCOMPRESSED)
        .ok_or_else(||anyhow::anyhow!("unsupported proving-key format"))?;
    // Checked deserialization retains curve, subgroup and canonical validation.
    let key = ProvingKey::deserialize_uncompressed(&mut remaining)?;
    ensure!(remaining.is_empty(), "unexpected trailing proving-key bytes");
    ensure!(encode_proving_key(&key)? == text, "non-canonical proving key");
    Ok(key)
}

thread_local! {
    static PREPARED_AUTHORIZATION_KEY: RefCell<Option<(String, ProvingKey)>> = const { RefCell::new(None) };
}

fn base()->Point {
    for counter in 0u64.. {
        let bytes=Sha256::digest([b"ACM-NIMPC-LAB-V2-COMMIT-BASE".as_slice(),&counter.to_le_bytes()].concat());
        if let Some(p)=EdwardsAffine::get_point_from_y_unchecked(Field::from_le_bytes_mod_order(&bytes),false) {
            let p=p.mul_by_cofactor_to_group(); if !p.is_zero() {return p;}
        }
    } unreachable!()
}
fn checked_spec(s:&Spec)->Result<()> {
    ensure!(s.protocol=="acm-voting-private-input-v4","wrong protocol");
    ensure!((1..=model::MAX_ORGANIZATIONS).contains(&s.credentials.len()),"bad roster size"); s.rule.validate()?;
    ensure!(s.public_key()?==base(),"unrecognized commitment base");
    let mut seen=HashSet::new();
    for c in &s.credentials { let f:Field=decode(c)?; ensure!(seen.insert(f),"duplicate credential"); }
    Ok(())
}
fn label(s:&str)->Result<Label> {
    let b=hex::decode(s)?; ensure!(b.len()==32 && hex::encode(&b)==s,"invalid label");
    Ok([Field::from_le_bytes_mod_order(&b[..16]),Field::from_le_bytes_mod_order(&b[16..])])
}
fn hv(cs:ConstraintSystemRef<Field>,v:&[FpVar<Field>])->Result<FpVar<Field>,SynthesisError> {
    let mut h=PoseidonSpongeVar::new(cs,poseidon_config());h.absorb(&v.to_vec())?;Ok(h.squeeze_field_elements(1)?.remove(0))
}
const DEFAULT_AUTH:u64=0x4446415554;
const DEFAULT_NF:u64=0x44464e554c;
const CHOICE_COMMIT:u64=0x43484f4943;
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Candidate {nullifier:String,c1:String,c2:String}
fn default_commitment(spec:&Spec,key:Field)->Field {
    hash_fields(&[Field::from(DEFAULT_AUTH),spec.context(),key])
}
fn default_nullifier(spec:&Spec,key:Field,nonce:Field)->Field {
    hash_fields(&[Field::from(DEFAULT_NF),spec.context(),key,nonce])
}
fn bind_cipher(cs:ConstraintSystemRef<Field>,x:&[FpVar<Field>],start:usize,b:&Candidate,code:u64,r:Scalar)->Result<Vec<Boolean<Field>>,SynthesisError> {
    let choice:Vec<_>=(1..=3).map(|c|Boolean::new_witness(cs.clone(),||Ok(code==c))).collect::<Result<_,_>>()?;
    let sum=choice.iter().fold(FpVar::Constant(Field::zero()),|a,b|a+FpVar::from(b.clone()));
    sum.enforce_equal(&FpVar::Constant(Field::from(1u64)))?;
    let rb=r.into_bigint().to_bits_le();
    let rb:Vec<_>=(0..Scalar::MODULUS_BIT_SIZE as usize).map(|i|Boolean::new_witness(cs.clone(),||Ok(rb[i]))).collect::<Result<_,_>>()?;
    let c1=EdwardsVar::new_witness(cs.clone(),||decode::<Point>(&b.c1).map_err(|_|SynthesisError::Unsatisfiable))?;
    let c2=EdwardsVar::new_witness(cs.clone(),||decode::<Point>(&b.c2).map_err(|_|SynthesisError::Unsatisfiable))?;
    c1.x.enforce_equal(&x[start])?;c1.y.enforce_equal(&x[start+1])?;
    c2.x.enforce_equal(&x[start+2])?;c2.y.enforce_equal(&x[start+3])?;
    c1.is_eq(&EdwardsVar::zero())?.enforce_equal(&Boolean::FALSE)?;
    EdwardsVar::constant(Point::generator()).scalar_mul_le(rb.iter())?.enforce_equal(&c1)?;
    let mut msg=EdwardsVar::zero();
    for(i,b)in choice.iter().enumerate(){msg+=b.select(&EdwardsVar::constant(Point::generator()*Scalar::from((i+1)as u64)),&EdwardsVar::zero())?;}
    (EdwardsVar::constant(base()).scalar_mul_le(rb.iter())?+msg).enforce_equal(&c2)?;Ok(choice)
}
#[derive(Clone)]
struct Authorization {
    spec:Spec,candidate:Candidate,default_commit:Field,active:bool,
    secret:Field,default_secret:Field,default_nonce:Field,code:u64,r:Scalar,
}
impl Authorization {
    fn inputs(&self)->Result<Vec<Field>> {
        let mut x=vec![self.spec.context(),decode(&self.candidate.nullifier)?];
        x.extend(coordinates(decode(&self.candidate.c1)?));x.extend(coordinates(decode(&self.candidate.c2)?));
        x.push(self.default_commit);Ok(x)
    }
}
impl ConstraintSynthesizer<Field> for Authorization {
    fn generate_constraints(self,cs:ConstraintSystemRef<Field>)->Result<(),SynthesisError> {
        let x:Vec<_>=self.inputs().map_err(|_|SynthesisError::Unsatisfiable)?.into_iter()
            .map(|v|FpVar::new_input(cs.clone(),||Ok(v))).collect::<Result<_,_>>()?;
        x[0].enforce_equal(&FpVar::Constant(self.spec.context()))?;
        let active=Boolean::new_witness(cs.clone(),||Ok(self.active))?;
        let af=FpVar::from(active.clone());let df=FpVar::from(!&active);
        let secret=FpVar::new_witness(cs.clone(),||Ok(self.secret))?;
        let dk=FpVar::new_witness(cs.clone(),||Ok(self.default_secret))?;
        let nonce=FpVar::new_witness(cs.clone(),||Ok(self.default_nonce))?;
        let cred=hv(cs.clone(),&[FpVar::Constant(Field::from(CREDENTIAL_DOMAIN)),secret.clone()])?;
        let mut member=FpVar::Constant(Field::from(1u64));
        for c in &self.spec.credentials {member*=&cred-decode::<Field>(c).map_err(|_|SynthesisError::Unsatisfiable)?;}
        (&member*&af).enforce_equal(&FpVar::Constant(Field::zero()))?;
        let def=hv(cs.clone(),&[FpVar::Constant(Field::from(DEFAULT_AUTH)),x[0].clone(),dk.clone()])?;
        ((def-&x[6])*&df).enforce_equal(&FpVar::Constant(Field::zero()))?;
        let real_nf=hv(cs.clone(),&[FpVar::Constant(Field::from(NULLIFIER_DOMAIN)),x[0].clone(),secret])?;
        let def_nf=hv(cs.clone(),&[FpVar::Constant(Field::from(DEFAULT_NF)),x[0].clone(),dk,nonce])?;
        active.select(&real_nf,&def_nf)?.enforce_equal(&x[1])?;
        let choices=bind_cipher(cs,&x,2,&self.candidate,self.code,self.r)?;
        (&df*(FpVar::Constant(Field::from(1u64))-FpVar::from(choices[2].clone()))).enforce_equal(&FpVar::Constant(Field::zero()))?;Ok(())
    }
}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct EncodingSlot {slot:usize,choice_commits:[String;3]}
fn choice_commitment(spec:&Spec,slot:usize,code:u64,labels:&[String;2],blind:Field)->Result<Field> {
    let mut values=vec![Field::from(CHOICE_COMMIT),spec.context(),Field::from(slot as u64),Field::from(code)];
    for value in labels{values.extend(label(value)?);}values.push(blind);Ok(hash_fields(&values))
}
#[derive(Clone)]
struct Encoding {spec:Spec,slot:EncodingSlot,candidate:Candidate,labels:[String;2],blind:Field,code:u64,r:Scalar}
impl Encoding {
    fn inputs(&self)->Result<Vec<Field>> {
        let mut x=vec![self.spec.context(),Field::from(self.slot.slot as u64)];
        x.extend(coordinates(decode(&self.candidate.c1)?));x.extend(coordinates(decode(&self.candidate.c2)?));
        for c in &self.slot.choice_commits{x.push(decode(c)?);}
        // label() checks canonical 32-byte labels; each public limb is 128 bits.
        for value in &self.labels{x.extend(label(value)?);}Ok(x)
    }
}
impl ConstraintSynthesizer<Field> for Encoding {
    fn generate_constraints(self,cs:ConstraintSystemRef<Field>)->Result<(),SynthesisError> {
        let x:Vec<_>=self.inputs().map_err(|_|SynthesisError::Unsatisfiable)?.into_iter()
            .map(|v|FpVar::new_input(cs.clone(),||Ok(v))).collect::<Result<_,_>>()?;
        x[0].enforce_equal(&FpVar::Constant(self.spec.context()))?;
        let mut allowed=FpVar::Constant(Field::from(1u64));
        for i in 0..self.spec.credentials.len(){allowed*=&x[1]-Field::from(i as u64);}
        allowed.enforce_equal(&FpVar::Constant(Field::zero()))?;
        let choices=bind_cipher(cs.clone(),&x,2,&self.candidate,self.code,self.r)?;
        let code=choices.iter().enumerate().fold(FpVar::Constant(Field::zero()),|sum,(i,b)|sum+FpVar::from(b.clone())*Field::from((i+1)as u64));
        let blind=FpVar::new_witness(cs.clone(),||Ok(self.blind))?;
        let mut values=vec![FpVar::Constant(Field::from(CHOICE_COMMIT)),x[0].clone(),x[1].clone(),code];
        values.extend(x[9..13].iter().cloned());values.push(blind);
        let chosen=choices[0].select(&x[6],&choices[1].select(&x[7],&x[8])?)?;
        hv(cs,&values)?.enforce_equal(&chosen)?;Ok(())
    }
}

#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Authorized {nullifier:String,c1:String,c2:String,authorization_proof:String}
impl Authorized {fn candidate(&self)->Candidate {Candidate{nullifier:self.nullifier.clone(),c1:self.c1.clone(),c2:self.c2.clone()}}}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Opening {ballot:Authorized,code:u64,randomness:String}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {labels:[String;2],blind:String}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
struct PublicRow {slot:usize,nullifier:String,c1:String,c2:String,input_labels:[String;2],authorization_proof:String,encoding_proof:String}
fn candidate(code:u64,r:Scalar,nf:Field)->Candidate {
    let(c1,c2)=encrypt(base(),code,r);Candidate{nullifier:encode(&nf),c1:encode(&c1),c2:encode(&c2)}
}
fn text<'a>(v:&'a Value,key:&str)->Result<&'a str>{v[key].as_str().ok_or_else(||anyhow::anyhow!("missing string: {key}"))}
fn auth_statement(spec:&Spec,dc:Field,c:Candidate)->Authorization {
    Authorization{spec:spec.clone(),candidate:c,default_commit:dc,active:false,secret:Field::zero(),default_secret:Field::zero(),default_nonce:Field::zero(),code:0,r:Scalar::zero()}
}
fn valid_authorization(spec:&Spec,dc:Field,vk:&VerifyingKey,b:&Authorized)->Result<()> {
    let p:Proof=decode(&b.authorization_proof)?;
    ensure!(!decode::<Point>(&b.c1)?.is_zero(),"zero C1");
    ensure!(Snark::verify(vk,&auth_statement(spec,dc,b.candidate()).inputs()?,&p)?,"invalid authorization proof");Ok(())
}
fn opening_r(o:&Opening)->Result<Scalar> {
    ensure!((1..=3).contains(&o.code),"invalid choice");let r:Scalar=decode(&o.randomness)?;
    ensure!(!r.is_zero(),"zero randomness");let(c1,c2)=encrypt(base(),o.code,r);
    ensure!(encode(&c1)==o.ballot.c1 && encode(&c2)==o.ballot.c2,"ciphertext opening mismatch");Ok(r)
}
fn prove_auth(pk:&ProvingKey,a:Authorization)->Result<Opening> {
    let proof=Snark::prove(pk,a.clone(),&mut OsRng)?;let c=a.candidate;
    Ok(Opening{ballot:Authorized{nullifier:c.nullifier,c1:c.c1,c2:c.c2,authorization_proof:encode(&proof)},code:a.code,randomness:encode(&a.r)})
}
pub fn execute(v:Value)->Result<Value>{
    let op=text(&v,"op")?;
    if op=="base" {return Ok(json!({"base":encode(&base())}));}
    if op=="unused_credential" {return Ok(json!({"credential":encode(&random_field())}));}
    if op=="credential" {let secret=random_field();return Ok(json!({"wallet":Wallet{organization:"private client".into(),secret:encode(&secret)},"credential":encode(&credential(secret))}));}
    if op == "prepare_authorization_key" {
        let hash = text(&v, "key_sha256")?;
        let key = decode_proving_key_with_hash(text(&v, "proving_key")?, Some(hash))?;
        PREPARED_AUTHORIZATION_KEY.with(|cached| *cached.borrow_mut() = Some((hash.into(), key)));
        return Ok(Value::Null);
    }
    let spec:Spec=serde_json::from_value(v["spec"].clone())?;checked_spec(&spec)?;
    if op=="prepare" {
        let n=spec.credentials.len();
        let (circuit,pairs)=garble::generate(n,&spec.rule)?;
        let mut slots=Vec::new();let mut tables=Vec::new();
        for i in 0..n {
            for pair in &pairs[i]{for l in pair{label(l)?;}ensure!(pair[0]!=pair[1],"duplicate labels");}
            let table:Vec<Choice>=(1..=3).map(|code|Choice{labels:std::array::from_fn(|j|pairs[i][j][((code>>j)&1)as usize].clone()),blind:encode(&random_field())}).collect();
            let mut commits=Vec::new();for (j,c) in table.iter().enumerate(){commits.push(encode(&choice_commitment(&spec,i,(j+1)as u64,&c.labels,decode(&c.blind)?)?));}
            slots.push(EncodingSlot{slot:i,choice_commits:commits.try_into().unwrap()});tables.push(table);
        }
        // Default authorization secret exists only during this transient setup.
        // Store N already proved templates, never the secret or default nonces.
        let dk=random_field();let dc=default_commitment(&spec,dk);let r=random_scalar();let nonce=random_field();
        let a=Authorization{spec:spec.clone(),candidate:candidate(3,r,default_nullifier(&spec,dk,nonce)),default_commit:dc,active:false,secret:Field::zero(),default_secret:dk,default_nonce:nonce,code:3,r};
        let sample=Encoding{spec:spec.clone(),slot:slots[0].clone(),candidate:a.candidate.clone(),labels:tables[0][2].labels.clone(),blind:decode(&tables[0][2].blind)?,code:3,r};
        let cs=ConstraintSystem::<Field>::new_ref();a.clone().generate_constraints(cs.clone())?;let ac=cs.num_constraints();
        let cs=ConstraintSystem::<Field>::new_ref();sample.clone().generate_constraints(cs.clone())?;let ec=cs.num_constraints();
        let(apk,avk)=Snark::circuit_specific_setup(a,&mut OsRng)?;let(epk,evk)=Snark::circuit_specific_setup(sample,&mut OsRng)?;
        let mut defaults=Vec::new();let mut seen=HashSet::new();
        for _ in 0..n {let nonce=random_field();let r=random_scalar();let nf=default_nullifier(&spec,dk,nonce);ensure!(seen.insert(nf),"default nullifier collision");
            defaults.push(prove_auth(&apk,Authorization{spec:spec.clone(),candidate:candidate(3,r,nf),default_commit:dc,active:false,secret:Field::zero(),default_secret:dk,default_nonce:nonce,code:3,r})?);}
        return Ok(json!({"circuit":circuit,"slots":slots,"tables":tables,"defaults":defaults,"default_authorization_commitment":encode(&dc),"authorization_pk":encode_proving_key(&apk)?,"encoding_pk":encode_proving_key(&epk)?,"authorization_vk":encode(&avk),"encoding_vk":encode(&evk),"constraints":{"authorization":ac,"encoding":ec}}));
    }
    if op=="evaluate" {
        let circuit:garble::Garbled=serde_json::from_value(v["circuit"].clone())?;
        let labels:Vec<String>=serde_json::from_value(v["labels"].clone())?;
        return Ok(json!({"passed":circuit.evaluate(&labels,spec.credentials.len(),&spec.rule)?}));
    }
    let dc:Field=decode(text(&v,"default_authorization_commitment")?)?;
    match op {
        "authorize"=>{
            let wallet:Wallet=serde_json::from_value(v["wallet"].clone())?;let secret:Field=decode(&wallet.secret)?;
            ensure!(spec.credentials.contains(&encode(&credential(secret))),"unregistered credential");
            let code=v["code"].as_u64().ok_or_else(||anyhow::anyhow!("invalid choice"))?;ensure!((1..=3).contains(&code),"invalid choice");let r=random_scalar();
            let authorization = Authorization{spec:spec.clone(),candidate:candidate(code,r,nullifier(spec.context(),secret)),default_commit:dc,active:true,secret,default_secret:Field::zero(),default_nonce:Field::zero(),code,r};
            let opening = if let Some(hash) = v["key_sha256"].as_str() {
                PREPARED_AUTHORIZATION_KEY.with(|cached| {
                    let cached = cached.borrow();
                    let (_, key) = cached.as_ref().filter(|(cached_hash, _)| cached_hash == hash)
                        .ok_or_else(|| anyhow::anyhow!("The voting proving key has not been prepared."))?;
                    prove_auth(key, authorization)
                })?
            } else {
                let key = decode_proving_key(text(&v, "proving_key")?)?;
                prove_auth(&key, authorization)?
            };
            Ok(serde_json::to_value(opening)?)
        },
        "verify_openings"=>{
            let vk:VerifyingKey=decode(text(&v,"authorization_vk")?)?;let openings:Vec<Opening>=serde_json::from_value(v["openings"].clone())?;
            for o in &openings{opening_r(o)?;valid_authorization(&spec,dc,&vk,&o.ballot)?;}
            Ok(json!({"valid":true}))
        },
        "encode"=>{
            let slots:Vec<EncodingSlot>=serde_json::from_value(v["slots"].clone())?;
            let tables:Vec<Vec<Choice>>=serde_json::from_value(v["tables"].clone())?;
            let openings:Vec<Opening>=serde_json::from_value(v["openings"].clone())?;
            let n=spec.credentials.len();ensure!(slots.len()==n && tables.len()==n && openings.len()==n,"wrong row count");
            let apk:VerifyingKey=decode(text(&v,"authorization_vk")?)?;let evk:VerifyingKey=decode(text(&v,"encoding_vk")?)?;
            let pk=decode_proving_key(text(&v,"proving_key")?)?;let mut rows=Vec::new();let mut seen=HashSet::new();
            for i in 0..n {
                ensure!(slots[i].slot==i && tables[i].len()==3,"invalid table or slot");
                for(j,c)in tables[i].iter().enumerate(){ensure!(encode(&choice_commitment(&spec,i,(j+1)as u64,&c.labels,decode(&c.blind)?)?)==slots[i].choice_commits[j],"preprocessing commitment mismatch");}
                let o=&openings[i];let r=opening_r(o)?;valid_authorization(&spec,dc,&apk,&o.ballot)?;
                ensure!(seen.insert(decode::<Field>(&o.ballot.nullifier)?),"duplicate nullifier");let c=&tables[i][o.code as usize-1];
                let e=Encoding{spec:spec.clone(),slot:slots[i].clone(),candidate:o.ballot.candidate(),labels:c.labels.clone(),blind:decode(&c.blind)?,code:o.code,r};
                let proof=Snark::prove(&pk,e.clone(),&mut OsRng)?;ensure!(Snark::verify(&evk,&e.inputs()?,&proof)?,"invalid generated encoding proof");
                rows.push(PublicRow{slot:i,nullifier:o.ballot.nullifier.clone(),c1:o.ballot.c1.clone(),c2:o.ballot.c2.clone(),input_labels:c.labels.clone(),authorization_proof:o.ballot.authorization_proof.clone(),encoding_proof:encode(&proof)});
            }Ok(json!({"rows":rows}))
        },
        "verify"=>{
            let slots:Vec<EncodingSlot>=serde_json::from_value(v["slots"].clone())?;let rows:Vec<PublicRow>=serde_json::from_value(v["rows"].clone())?;
            let n=spec.credentials.len();ensure!(rows.len()==n && slots.len()==n,"wrong record count");
            let avk:VerifyingKey=decode(text(&v,"authorization_vk")?)?;let evk:VerifyingKey=decode(text(&v,"encoding_vk")?)?;let mut seen=HashSet::new();
            for(i,(row,slot))in rows.iter().zip(slots.iter()).enumerate(){
                ensure!(row.slot==i && slot.slot==i,"noncanonical slot order");ensure!(seen.insert(decode::<Field>(&row.nullifier)?),"duplicate nullifier");
                let a=Authorized{nullifier:row.nullifier.clone(),c1:row.c1.clone(),c2:row.c2.clone(),authorization_proof:row.authorization_proof.clone()};valid_authorization(&spec,dc,&avk,&a)?;
                let e=Encoding{spec:spec.clone(),slot:slot.clone(),candidate:a.candidate(),labels:row.input_labels.clone(),blind:Field::zero(),code:0,r:Scalar::zero()};
                let proof:Proof=decode(&row.encoding_proof)?;ensure!(Snark::verify(&evk,&e.inputs()?,&proof)?,"invalid encoding proof");
            }Ok(json!({"valid":true}))
        },_=>bail!("unknown native operation")
    }
}
#[cfg(test)]
mod key_tests {
    use super::*;
    #[derive(Clone)]
    struct Tiny;
    impl ConstraintSynthesizer<Field> for Tiny {
        fn generate_constraints(self, cs: ConstraintSystemRef<Field>) -> Result<(), SynthesisError> {
            let x = FpVar::new_witness(cs.clone(), || Ok(Field::from(3u64)))?;
            let y = FpVar::new_input(cs, || Ok(Field::from(9u64)))?;
            (&x * &x).enforce_equal(&y)
        }
    }
    fn key() -> ProvingKey { Snark::circuit_specific_setup(Tiny, &mut OsRng).unwrap().0 }

    #[test]
    fn checked_roundtrip_and_required_parameter_format() {
        let pk = key();
        let new = encode_proving_key(&pk).unwrap();
        assert_eq!(encode(&decode_proving_key(&new).unwrap()), encode(&pk));
        assert!(decode_proving_key(&encode(&pk)).is_err());
    }

    #[test]
    fn prepared_key_is_bound_to_its_digest_and_failed_preparation_keeps_it() {
        let text = encode_proving_key(&key()).unwrap();
        let hash = hex::encode(Sha256::digest(hex::decode(&text).unwrap()));
        let request = json!({"op": "prepare_authorization_key", "key_sha256": hash, "proving_key": text});
        execute(request.clone()).unwrap();
        let mut invalid = request;
        invalid["key_sha256"] = json!("00".repeat(32));
        assert!(execute(invalid).is_err());
        PREPARED_AUTHORIZATION_KEY.with(|cached| {
            assert_eq!(cached.borrow().as_ref().unwrap().0, hash);
        });
    }
    #[test]
    fn rejects_invalid_curve_point_in_uncompressed_key() {
        let mut raw = hex::decode(encode_proving_key(&key()).unwrap()).unwrap();
        // The VK begins with alpha_g1; (0,0) is off the BLS12-381 G1 curve.
        raw[PK_UNCOMPRESSED.len()..PK_UNCOMPRESSED.len()+96].fill(0);
        assert!(decode_proving_key(&hex::encode(raw)).is_err());
    }
    #[test]
    fn rejects_on_curve_point_outside_prime_order_subgroup() {
        use ark_bls12_381::{Fq, G1Affine};
        let bad = (0u64..).find_map(|i| {
            G1Affine::get_point_from_x_unchecked(Fq::from(i), false)
                .filter(|p| !p.is_in_correct_subgroup_assuming_on_curve())
        }).unwrap();
        assert!(bad.is_on_curve());
        let mut pk = key();
        pk.vk.alpha_g1 = bad;
        assert!(decode_proving_key(&encode_proving_key(&pk).unwrap()).is_err());
    }
    #[test]
    fn rejects_trailing_and_noncanonical_encodings() {
        let pk = key();
        let text = encode_proving_key(&pk).unwrap();
        assert!(decode_proving_key(&(text.clone()+"00")).is_err());
        assert!(decode_proving_key(&text.to_uppercase()).is_err());
        assert!(decode_proving_key(&text[..text.len()-2]).is_err());
    }
}

#[cfg(test)]
mod relation_tests {
    use super::*;
    fn fixture()->(Authorization,Authorization,Encoding) {
        let secret=Field::from(11u64);let dk=Field::from(12u64);let nonce=Field::from(13u64);
        let spec=Spec{protocol:"acm-voting-private-input-v4".into(),title:"Proof tests".into(),election_id:"10".repeat(32),credentials:vec![encode(&credential(secret))],tally_public_key:encode(&base()),rule:model::Rule::default()};
        let dc=default_commitment(&spec,dk);let r=random_scalar();
        let a=Authorization{spec:spec.clone(),candidate:candidate(1,r,nullifier(spec.context(),secret)),default_commit:dc,active:true,secret,default_secret:Field::zero(),default_nonce:Field::zero(),code:1,r};
        let r=random_scalar();let d=Authorization{spec:spec.clone(),candidate:candidate(3,r,default_nullifier(&spec,dk,nonce)),default_commit:dc,active:false,secret:Field::zero(),default_secret:dk,default_nonce:nonce,code:3,r};
        let labels=["12".repeat(32),"34".repeat(32)];let blind=random_field();
        let slot=EncodingSlot{slot:0,choice_commits:std::array::from_fn(|j|encode(&choice_commitment(&spec,0,(j+1)as u64,&labels,blind).unwrap()))};
        let e=Encoding{spec,slot,candidate:a.candidate.clone(),labels,blind,code:1,r:a.r};(a,d,e)
    }
    fn sat<C:ConstraintSynthesizer<Field>>(c:C)->(bool,usize) {
        let cs=ConstraintSystem::<Field>::new_ref();c.generate_constraints(cs.clone()).unwrap();(cs.is_satisfied().unwrap(),cs.num_constraints())
    }
    #[test]
    fn authorization_hidden_branch_same_shape_and_both_verify() {
        let(a,d,_)=fixture();assert_eq!(sat(a.clone()),sat(d.clone()));assert!(sat(a.clone()).0);
        let(pk,vk)=Snark::circuit_specific_setup(a.clone(),&mut OsRng).unwrap();
        for c in [a,d] {let proof=Snark::prove(&pk,c.clone(),&mut OsRng).unwrap();assert!(Snark::verify(&vk,&c.inputs().unwrap(),&proof).unwrap());}
    }
    #[test]
    fn refuses_invalid_membership_default_secret_default_yes_and_zero() {
        let(a,d,_)=fixture();let mut bad=a.clone();bad.secret+=Field::from(1u64);assert!(!sat(bad).0);
        let mut bad=d.clone();bad.default_secret+=Field::from(1u64);assert!(!sat(bad).0);
        let mut bad=d.clone();bad.code=1;bad.candidate=candidate(1,bad.r,decode(&bad.candidate.nullifier).unwrap());assert!(!sat(bad).0);
        let mut bad=a.clone();bad.code=0;bad.candidate=candidate(0,bad.r,decode(&bad.candidate.nullifier).unwrap());assert!(!sat(bad).0);
        let mut bad=a;bad.r=Scalar::zero();bad.candidate=candidate(1,bad.r,decode(&bad.candidate.nullifier).unwrap());assert!(!sat(bad).0);
    }
    #[test]
    fn refuses_alternative_labels_blind_choice_slot_and_self_selected_commitments() {
        let(_,_,e)=fixture();assert!(sat(e.clone()).0);
        let mut bad=e.clone();bad.labels[0]="00".repeat(32);assert!(!sat(bad).0);
        let mut bad=e.clone();bad.blind+=Field::from(1u64);assert!(!sat(bad).0);
        let mut bad=e.clone();bad.code=2;assert!(!sat(bad).0);
        let mut bad=e.clone();bad.slot.slot=1;assert!(!sat(bad).0);
        let(pk,vk)=Snark::circuit_specific_setup(e.clone(),&mut OsRng).unwrap();
        let mut forged=e.clone();forged.labels[0]="99".repeat(32);forged.slot.choice_commits[0]=encode(&choice_commitment(&forged.spec,0,1,&forged.labels,forged.blind).unwrap());
        assert!(sat(forged.clone()).0);let proof=Snark::prove(&pk,forged,&mut OsRng).unwrap();
        assert!(!Snark::verify(&vk,&e.inputs().unwrap(),&proof).unwrap());
    }
    #[test]
    fn every_public_input_is_bound_and_proofs_cannot_be_mixed() {
        let(a,d,e)=fixture();let(apk,avk)=Snark::circuit_specific_setup(a.clone(),&mut OsRng).unwrap();
        let proof=Snark::prove(&apk,a.clone(),&mut OsRng).unwrap();let inputs=a.inputs().unwrap();
        for i in 0..inputs.len(){let mut bad=inputs.clone();bad[i]+=Field::from(1u64);assert!(!Snark::verify(&avk,&bad,&proof).unwrap());}
        let dp=Snark::prove(&apk,d,&mut OsRng).unwrap();assert!(!Snark::verify(&avk,&inputs,&dp).unwrap());
        let(epk,evk)=Snark::circuit_specific_setup(e.clone(),&mut OsRng).unwrap();let proof=Snark::prove(&epk,e.clone(),&mut OsRng).unwrap();let inputs=e.inputs().unwrap();
        for i in 0..inputs.len(){let mut bad=inputs.clone();bad[i]+=Field::from(1u64);assert!(!Snark::verify(&evk,&bad,&proof).unwrap());}
    }
}

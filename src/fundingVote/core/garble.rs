//! BHR12-style projective four-row garbling, with HMAC-SHA256 dual-key pads.
//! Type bits are excluded from PRF keys; no free-XOR or correlated labels.
//! Correct preprocessing is trusted. Release waits for a complete frozen input;
//! this is not a claim of unconditional adaptive security of the dual-key cipher.
use crate::{circuit::{self,Gate}, model::Rule};
use anyhow::{bail,ensure,Result};
use hmac::{Hmac,Mac};
use rand::{rngs::OsRng,RngCore};
use serde::{Deserialize,Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

pub const SCHEME: &str = "bhr12-four-row-hmac-sha256-255-v1";
type Label = [u8;32];
type InputPairs = Vec<[[String;2];2]>;
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Garbled {
    scheme: String, slots: usize, rule: Rule, nonce: String,
    gates: Vec<Gate>, tables: Vec<[String;4]>, output: usize,
    constants: [String;2], decoding: [String;2],
}
fn decode(text: &str) -> Result<Label> {
    let bytes=hex::decode(text)?;
    ensure!(bytes.len()==32 && hex::encode(&bytes)==text,"noncanonical or wrong-length label");
    Ok(bytes.try_into().unwrap())
}
fn pad(label: &Label, nonce: &Label, out: usize, a: u8, b: u8) -> Label {
    let mut key=*label;key[31]&=254;
    let mut mac=Hmac::<Sha256>::new_from_slice(&key).expect("fixed HMAC key");
    mac.update(b"ACM-BHR12-DKC-v1\0");mac.update(nonce);
    mac.update(&(out as u64).to_be_bytes());mac.update(&[a,b]);
    mac.finalize().into_bytes().into()
}
fn crypt(a: &Label, b: &Label, nonce: &Label, out: usize, value: &Label) -> Label {
    let x=pad(a,nonce,out,a[31]&1,b[31]&1);
    let y=pad(b,nonce,out,a[31]&1,b[31]&1);
    std::array::from_fn(|i| x[i]^y[i]^value[i])
}

pub fn generate(slots: usize, rule: &Rule) -> Result<(Garbled,InputPairs)> {
    let circuit=circuit::compile(slots,rule)?;let mut rng=OsRng;
    let mut nonce=[0;32];rng.fill_bytes(&mut nonce);
    let pairs: Vec<[Label;2]>=(0..circuit.wires()).map(|i| {
        let permutation=if i==circuit.output {0} else {(rng.next_u32()&1) as u8};
        std::array::from_fn(|bit| {let mut label=[0;32];rng.fill_bytes(&mut label);
            label[31]=(label[31]&254)|(permutation^bit as u8);label})
    }).collect();
    let mut tables=Vec::with_capacity(circuit.gates.len());
    for &[a,b,out,truth] in &circuit.gates {
        let mut table=std::array::from_fn(|_| String::new());
        for x in 0..2 {for y in 0..2 {
            let (la,lb)=(&pairs[a][x],&pairs[b][y]);
            let selected=(truth>>(2*x+y))&1;
            table[2*(la[31]&1) as usize+(lb[31]&1) as usize]=hex::encode(crypt(la,lb,&nonce,out,&pairs[out][selected]));
        }}
        tables.push(table);
    }
    let inputs=pairs[..circuit.inputs].chunks_exact(2)
        .map(|chunk| std::array::from_fn(|j| chunk[j].map(hex::encode))).collect();
    Ok((Garbled{scheme:SCHEME.into(),slots,rule:rule.clone(),nonce:hex::encode(nonce),
        gates:circuit.gates,tables,output:circuit.output,
        constants:[hex::encode(pairs[circuit.inputs][0]),hex::encode(pairs[circuit.inputs+1][1])],
        decoding:pairs[circuit.output].map(hex::encode)},inputs))
}

impl Garbled {
    pub fn evaluate(&self, labels: &[String], slots: usize, rule: &Rule) -> Result<bool> {
        let circuit=circuit::compile(slots,rule)?;
        ensure!(self.scheme==SCHEME && self.slots==slots && self.rule==*rule
            && self.gates==circuit.gates && self.output==circuit.output,
            "garbled circuit shape does not match the pinned rule");
        ensure!(labels.len()==circuit.inputs && self.tables.len()==circuit.gates.len(),"invalid garbling shape");
        let nonce=decode(&self.nonce)?;
        let mut wires=labels.iter().map(|s| decode(s)).collect::<Result<Vec<_>>>()?;
        for c in &self.constants {wires.push(decode(c)?);}
        for (&[a,b,out,_],table) in self.gates.iter().zip(&self.tables) {
            let row=2*(wires[a][31]&1) as usize+(wires[b][31]&1) as usize;
            // Validate all four encodings, including rows not selected by this input.
            let entries=table.iter().map(|s| decode(s)).collect::<Result<Vec<_>>>()?;
            wires.push(crypt(&wires[a],&wires[b],&nonce,out,&entries[row]));
        }
        let zero=decode(&self.decoding[0])?;let one=decode(&self.decoding[1])?;
        let is_zero=bool::from(wires[self.output].ct_eq(&zero));
        let is_one=bool::from(wires[self.output].ct_eq(&one));
        if is_zero {return Ok(false);} if is_one {return Ok(true);}
        bail!("invalid garbled output label")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn selected(pairs: &InputPairs, codes: &[usize]) -> Vec<String> {
        codes.iter().enumerate().flat_map(|(i,c)|
            (0..2).map(move |j| pairs[i][j][(c>>j)&1].clone())).collect()
    }
    #[test]
    fn hmac_matches_python_fixture_and_excludes_type_bit() {
        let nonce=std::array::from_fn(|i| i as u8);let mut label=nonce;
        let expected="3b1f7b088ecd607d53eae52c9ea4665dc69c8b86dffcb0459889c0bb13dc2cb8";
        assert_eq!(hex::encode(pad(&label,&nonce,257,1,0)),expected);
        label[31]^=1;assert_eq!(hex::encode(pad(&label,&nonce,257,1,0)),expected);
    }
    #[test]
    fn complete_inputs_match_threshold_and_bad_labels_fail() {
        for rule in [Rule::default(),Rule{inclusive:true,zero_pass:true,..Rule::default()}] {
            let (gc,pairs)=generate(3,&rule).unwrap();
            for mut pattern in 0..27 {
                let codes:Vec<_>=(0..3).map(|_| {let c=pattern%3+1;pattern/=3;c}).collect();
                let yes=codes.iter().filter(|&&c| c==1).count();let no=codes.iter().filter(|&&c| c==2).count();
                let expected=if yes+no==0 {rule.zero_pass} else if rule.inclusive {yes>=no} else {yes>no};
                assert_eq!(gc.evaluate(&selected(&pairs,&codes),3,&rule).unwrap(),expected);
            }
            assert!(gc.evaluate(&vec!["00".repeat(32);6],3,&rule).is_err());
            assert!(gc.evaluate(&selected(&pairs,&[1,2,3])[..5],3,&rule).is_err());
        }
        let rule=Rule{numerator:9999,denominator:10000,inclusive:true,zero_pass:false};
        let (gc,pairs)=generate(16,&rule).unwrap();
        assert!(gc.evaluate(&selected(&pairs,&[1;16]),16,&rule).unwrap());
        assert!(!gc.evaluate(&selected(&pairs,&[3;16]),16,&rule).unwrap());
        let mut codes=[1;16];codes[15]=2;
        assert!(!gc.evaluate(&selected(&pairs,&codes),16,&rule).unwrap());
    }
    #[test]
    fn malformed_records_and_changed_shapes_fail_closed() {
        let rule=Rule::default();let (gc,pairs)=generate(2,&rule).unwrap();
        let labels=selected(&pairs,&[1,2]);let original=serde_json::to_value(&gc).unwrap();
        let mut cases=Vec::new();
        for (field,value) in [("scheme",json!("unknown")),("slots",json!(3)),
            ("output",json!(usize::MAX)),("nonce",json!("AB".repeat(32))),
            ("constants",json!(["00".repeat(32)])),("decoding",json!([])),
            ("tables",json!([])),("unknown",json!(true))] {
            let mut value_copy=original.clone();value_copy[field]=value;cases.push(value_copy);
        }
        for field in [0,1,2,3] {
            let mut changed=original.clone();changed["gates"][0][field]=json!(usize::MAX);cases.push(changed);
        }
        let mut changed=original.clone();changed["rule"]["inclusive"]=json!(true);cases.push(changed);
        let mut changed=original.clone();changed["tables"][0][0]=json!("AB".repeat(32));cases.push(changed);
        let mut changed=original;changed["tables"][0]=json!(["00".repeat(32)]);cases.push(changed);
        for value in cases {
            if let Ok(changed)=serde_json::from_value::<Garbled>(value) {
                assert!(changed.evaluate(&labels,2,&rule).is_err());
            }
        }
        let mut labels=labels;labels[0]="AB".repeat(32);
        assert!(gc.evaluate(&labels,2,&rule).is_err());
    }
}

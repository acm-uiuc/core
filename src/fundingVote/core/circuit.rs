//! Canonical Boolean threshold circuit. Codes: Yes=1, No=2, Abstain=3.
use crate::model::{Rule, MAX_ORGANIZATIONS};
use anyhow::{ensure, Result};

pub type Gate = [usize; 4]; // a, b, output wire, four-bit truth table
pub struct Circuit {
    pub inputs: usize,
    pub gates: Vec<Gate>,
    pub output: usize,
}
impl Circuit {
    pub fn wires(&self) -> usize { self.inputs + 2 + self.gates.len() }
}

struct Builder { zero: usize, one: usize, gates: Vec<Gate> }
impl Builder {
    fn gate(&mut self, mut a: usize, mut b: usize, mut truth: usize) -> usize {
        let out = self.one + 1 + self.gates.len();
        // Normalize once, at construction: distinct inputs, a < b < output.
        if a == b {
            b = if a != self.zero { self.zero } else { self.one };
            truth = (0..2).flat_map(|x| (0..2).map(move |y| (x,y)))
                .map(|(x,y)| ((truth >> (3*x)) & 1) << (2*x+y)).sum();
        }
        if a > b {
            std::mem::swap(&mut a, &mut b);
            truth = (0..2).flat_map(|x| (0..2).map(move |y| (x,y)))
                .map(|(x,y)| ((truth >> (2*y+x)) & 1) << (2*x+y)).sum();
        }
        assert!(a < b && b < out && truth < 16);
        self.gates.push([a,b,out,truth]); out
    }
    fn and(&mut self, a: usize, b: usize) -> usize { self.gate(a,b,0b1000) }
    fn or(&mut self, a: usize, b: usize) -> usize { self.gate(a,b,0b1110) }
    fn xor(&mut self, a: usize, b: usize) -> usize { self.gate(a,b,0b0110) }
    fn not(&mut self, a: usize) -> usize { self.xor(a,self.one) }
    fn add(&mut self, a: &[usize], b: &[usize], width: usize) -> Vec<usize> {
        let mut carry = self.zero;
        (0..width).map(|i| {
            let x = a.get(i).copied().unwrap_or(self.zero);
            let y = b.get(i).copied().unwrap_or(self.zero);
            let t = self.xor(x,y); let bit = self.xor(t,carry);
            let u = self.and(x,y); let v = self.and(t,carry);
            carry = self.or(u,v); bit
        }).collect()
    }
    fn mul_constant(&mut self, value: &[usize], factor: u32, width: usize) -> Vec<usize> {
        let mut result = vec![self.zero; width];
        for shift in 0..(u32::BITS - factor.leading_zeros()) as usize {
            if (factor >> shift) & 1 != 0 {
                let shifted: Vec<_> = std::iter::repeat_n(self.zero,shift)
                    .chain(value.iter().copied()).take(width).collect();
                result = self.add(&result,&shifted,width);
            }
        }
        result
    }
    fn compare(&mut self, a: &[usize], b: &[usize], inclusive: bool) -> usize {
        let (mut equal,mut greater) = (self.one,self.zero);
        for (&x,&y) in a.iter().rev().zip(b.iter().rev()) {
            let ny = self.not(y); let xy = self.and(x,ny);
            let t = self.and(equal,xy); greater = self.or(greater,t);
            let t = self.xor(x,y); let nt = self.not(t); equal = self.and(equal,nt);
        }
        if inclusive { self.or(greater,equal) } else { greater }
    }
}

pub fn compile(slots: usize, rule: &Rule) -> Result<Circuit> {
    ensure!((1..=MAX_ORGANIZATIONS).contains(&slots),"unsupported organization count");
    rule.validate()?;
    let mut b = Builder { zero: slots*2, one: slots*2+1, gates: Vec::new() };
    let count_width = (usize::BITS - slots.leading_zeros()) as usize;
    let (mut yes,mut no) = (vec![b.zero; count_width],vec![b.zero; count_width]);
    for i in 0..slots {
        let (lo,hi) = (2*i,2*i+1);
        let nhi = b.not(hi); let is_yes = b.and(lo,nhi);
        let nlo = b.not(lo); let is_no = b.and(nlo,hi);
        yes = b.add(&yes,&[is_yes],count_width);
        no = b.add(&no,&[is_no],count_width);
    }
    let total = b.add(&yes,&no,count_width);
    // Legal products are <= MAX_ORGANIZATIONS*10000. No count or product can wrap.
    let width = (usize::BITS - (slots*rule.denominator as usize).leading_zeros()) as usize;
    let left = b.mul_constant(&yes,rule.denominator,width);
    let right = b.mul_constant(&total,rule.numerator,width);
    let threshold = b.compare(&left,&right,rule.inclusive);
    let mut any_voted = b.zero;
    for bit in total { any_voted = b.or(any_voted,bit); }
    let otherwise = if rule.zero_pass { b.one } else { b.zero };
    let t = b.xor(threshold,otherwise); let t = b.and(any_voted,t);
    let output = b.xor(otherwise,t);
    Ok(Circuit { inputs: slots*2, gates: b.gates, output })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn evaluate(circuit: &Circuit, codes: &[u8]) -> bool {
        let mut wires: Vec<_> = codes.iter().flat_map(|c| [c&1 != 0,c&2 != 0]).collect();
        wires.extend([false,true]);
        for &[a,b,out,truth] in &circuit.gates {
            assert!(a < b && b < out && out == wires.len());
            wires.push((truth >> (2*usize::from(wires[a])+usize::from(wires[b]))) & 1 != 0);
        }
        wires[circuit.output]
    }
    fn expected(rule: &Rule, yes: usize, no: usize) -> bool {
        if yes+no == 0 { return rule.zero_pass; }
        let (a,b) = (yes as u64*rule.denominator as u64,(yes+no) as u64*rule.numerator as u64);
        if rule.inclusive { a >= b } else { a > b }
    }
    #[test]
    fn exhaustive_original_input_patterns() {
        let mut checks = 0;
        let rules = [Rule::default(),Rule{inclusive:true,..Rule::default()},
            Rule{numerator:2,denominator:3,..Rule::default()},
            Rule{numerator:0,denominator:1,zero_pass:true,..Rule::default()},
            Rule{numerator:1,denominator:1,inclusive:true,..Rule::default()}];
        for n in 1..=5 {
            for rule in &rules {
                let circuit = compile(n,rule).unwrap();
                for mut pattern in 0..3usize.pow(n as u32) {
                    let codes: Vec<_> = (0..n).map(|_| { let c=(pattern%3+1) as u8; pattern/=3; c }).collect();
                    let yes=codes.iter().filter(|&&c| c==1).count();let no=codes.iter().filter(|&&c| c==2).count();
                    assert_eq!(evaluate(&circuit,&codes),expected(rule,yes,no)); checks+=1;
                }
            }
        }
        assert_eq!(checks,1815);
    }
    #[test]
    fn all_roster_sizes_counts_and_boundary_rules() {
        for n in (1..=16).chain([32, 33, 48, 63, MAX_ORGANIZATIONS]) {
            for denominator in [1,2,3,7,9999,10000] {
                for numerator in [0,1,denominator/2,denominator-1,denominator] {
                    for inclusive in [false,true] { for zero_pass in [false,true] {
                        let rule=Rule{numerator,denominator,inclusive,zero_pass};
                        let circuit=compile(n,&rule).unwrap();
                        for yes in 0..=n { for no in 0..=n-yes {
                            let mut codes=vec![3;n];codes[..yes].fill(1);codes[yes..yes+no].fill(2);
                            assert_eq!(evaluate(&circuit,&codes),expected(&rule,yes,no));
                            codes.reverse();assert_eq!(evaluate(&circuit,&codes),expected(&rule,yes,no));
                        }}
                    }}
                }
            }
        }
    }
    #[test]
    fn canonical_shapes_match_frozen_python_fixtures() {
        use sha2::{Digest,Sha256};
        let cases=[
            (1,Rule{numerator:1,denominator:1,..Rule::default()},"50154c24ac11a1408770feafb2f6f00f99198892a98f12bfe334b1790545d7a0"),
            (3,Rule::default(),"08118d1fa95b0fe15f881b3117878ec698f70a9faa66f8a6da4a74fe77d1f450"),
            (16,Rule{numerator:9999,denominator:10000,inclusive:true,..Rule::default()},"100fed09c5357dfc5e76ba544cc84eb45f1499581f936e60f4d99ad7c8bfe845"),
            (16,Rule{numerator:0,denominator:10000,zero_pass:true,..Rule::default()},"0e2b7357f611aba9d50043dec9ee3b076bc75006cbf693813a7af018f8a54be3")];
        for (n,rule,expected) in cases {
            let c=compile(n,&rule).unwrap();
            let bytes=serde_json::to_vec(&serde_json::json!({"gates":c.gates,"output":c.output,"inputs":c.inputs})).unwrap();
            assert_eq!(hex::encode(Sha256::digest(bytes)),expected);
        }
    }
    #[test]
    fn invalid_bounds_are_rejected() {
        for n in [0,MAX_ORGANIZATIONS+1,usize::MAX] { assert!(compile(n,&Rule::default()).is_err()); }
        for (numerator,denominator) in [(0,0),(10001,10000),(1,10001)] {
            assert!(compile(1,&Rule{numerator,denominator,..Rule::default()}).is_err());
        }
    }
}

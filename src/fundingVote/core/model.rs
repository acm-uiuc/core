use crate::crypto::{self, Field, Point};
use anyhow::{ensure, Result};
use ark_ff::Zero;
use serde::{Deserialize, Serialize};


#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub numerator: u32,
    pub denominator: u32,
    pub inclusive: bool,
    pub zero_pass: bool,
}

impl Default for Rule {
    fn default() -> Self {
        Self {
            numerator: 1,
            denominator: 2,
            inclusive: false,
            zero_pass: false,
        }
    }
}

impl Rule {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=10_000).contains(&self.denominator),
            "denominator must be 1..10000"
        );
        ensure!(
            self.numerator <= self.denominator,
            "threshold must be between 0 and 1"
        );
        Ok(())
    }

}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Spec {
    pub protocol: String,
    pub title: String,
    pub election_id: String,
    pub credentials: Vec<String>,
    pub tally_public_key: String,
    pub rule: Rule,
}

impl Spec {
    pub fn context(&self) -> Field {
        crypto::context(&serde_json::to_vec(self).expect("Spec serialization"))
    }

    pub fn public_key(&self) -> Result<Point> {
        let point: Point = crypto::decode(&self.tally_public_key)?;
        ensure!(!point.is_zero(), "identity public key");
        Ok(point)
    }

}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Wallet {
    pub organization: String,
    pub secret: String,
}


pub const MAX_ORGANIZATIONS: usize = 64;

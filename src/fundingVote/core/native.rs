use std::io::{self, Read};

fn main() -> anyhow::Result<()> {
    let mut request = String::new();
    io::stdin().read_to_string(&mut request)?;
    let reply = voting_engine::execute(serde_json::from_str(&request)?)?;
    println!("{}", serde_json::to_string(&reply)?);
    Ok(())
}

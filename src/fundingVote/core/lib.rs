mod circuit;
mod crypto;
mod engine;
mod garble;
mod model;

pub use engine::execute;

#[cfg(target_arch = "wasm32")]
mod browser {
    use super::execute;
    use serde_json::{json, Value};

    #[link(wasm_import_module = "vote")]
    extern "C" {
        fn random_bytes(pointer: *mut u8, length: usize);
    }

    fn browser_random(bytes: &mut [u8]) -> Result<(), getrandom::Error> {
        unsafe { random_bytes(bytes.as_mut_ptr(), bytes.len()) };
        Ok(())
    }

    getrandom::register_custom_getrandom!(browser_random);

    fn buffer(bytes: Box<[u8]>) -> (u32, u32) {
        let length = bytes.len() as u32;
        let pointer = Box::into_raw(bytes) as *mut u8 as u32;
        (pointer, length)
    }

    #[no_mangle]
    pub extern "C" fn vote_alloc(length: u32) -> u32 {
        buffer(vec![0; length as usize].into_boxed_slice()).0
    }

    #[no_mangle]
    pub unsafe extern "C" fn vote_free(pointer: u32, length: u32) {
        let allocation = std::ptr::slice_from_raw_parts_mut(pointer as *mut u8, length as usize);
        drop(Box::from_raw(allocation));
    }

    #[no_mangle]
    pub unsafe extern "C" fn vote_execute(pointer: u32, length: u32) -> u64 {
        let input = std::slice::from_raw_parts(pointer as *const u8, length as usize);
        let result = serde_json::from_slice::<Value>(input)
            .map_err(anyhow::Error::from)
            .and_then(|request| match request["op"].as_str() {
                Some("credential" | "prepare_authorization_key" | "authorize" | "verify_openings" | "verify" | "evaluate") => {
                    execute(request)
                }
                _ => anyhow::bail!("unsupported client operation"),
            });
        let response = match result {
            Ok(value) => json!({"value": value}),
            Err(error) => json!({"error": error.to_string()}),
        };
        let (out, size) = buffer(serde_json::to_vec(&response).unwrap().into_boxed_slice());
        ((size as u64) << 32) | out as u64
    }
}

#![no_main]

use libfuzzer_sys::fuzz_target;
use mori_server::auth::SessionSigner;
use mori_server::invite;

fuzz_target!(|data: &[u8]| {
    if let Ok(token) = std::str::from_utf8(data) {
        let signer = SessionSigner::new("fuzz-target-key");
        let _ = invite::verify(&signer, token, 0);
        let _ = signer.verify(token);
        let _ = signer.verify_bytes(token);
    }
});

//! Write headers: what a writer signs beside each content record, and what
//! makes one acceptable. This is `keying/writeHeader` of `@tearleads/crypto`.
//!
//! - [`WriteHeader::normalize`] and [`WriteHeader::normalize_unsigned`] read
//!   a header; [`WriteHeader::signing_bytes`] and [`WriteHeader::hash`] are
//!   what it is signed over and named by.
//! - [`verify_write_header`] holds a signed header to its nonce domain, its
//!   writer's key, what its caller expects, and the committed key targets
//!   and container paths that authorize its writer, and names its signature
//!   as the one obligation left.
//!
//! Signing stays in `@tearleads/crypto`, which holds the private key.

mod verify;
mod write_header;

#[cfg(test)]
mod tests;

pub use self::verify::{VerifiedWriteHeader, WriteHeaderInput, verify_write_header};
pub use self::write_header::WriteHeader;

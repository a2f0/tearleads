//! The keying foundation held to the TypeScript it mirrors.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from its
//! readers, serializer, and encodings, through their mirrors here.

mod artifacts;
mod guard;
mod readers;

use super::Draft;
use super::vectors::Arguments;
use crate::encode_lower_hex;

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// The record, key, and label a record reader's vector gives it.
fn field(args: Arguments<'_>) -> (super::JsRecord<'_>, &str, &str) {
    (args.record("record"), args.text("key"), args.text("label"))
}

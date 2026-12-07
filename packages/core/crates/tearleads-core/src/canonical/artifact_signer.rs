//! Which of a user's keys signed an artifact, as its signed device name says.

/// The signing authority a signed device name designates.
///
/// An access event's `signerDeviceId` and a write header's `writerDeviceId`
/// are names the signer chooses and the signature covers. A device of the
/// user's device chain names itself and the chain state it signed under as
/// `device:<device id>:<state hash>`; any other name is the user's root
/// signing key. The name only says which key to look for: the signature must
/// still verify under that key, so a root key naming a device, or a device
/// using a free name, verifies under neither.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactSigner<'a> {
    /// The user's root signing key.
    Root,
    /// A device of the user's device chain.
    Device {
        /// The device's id: a lowercase hyphenated UUID.
        device_id: &'a str,
        /// The user device state the signer cites as the one it signed under.
        state_hash: &'a str,
    },
}

const fn is_lower_hex(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

/// Lowercase hex in the hyphenated 8-4-4-4-12 layout of a UUID.
fn is_device_id(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                is_lower_hex(byte)
            }
        })
}

fn is_state_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(is_lower_hex)
}

/// Reads which key `device_name` designates. A name that is not exactly a
/// device signer name designates the root key.
#[must_use]
pub fn parse_artifact_signer(device_name: &str) -> ArtifactSigner<'_> {
    device_name
        .strip_prefix("device:")
        .and_then(|rest| rest.split_once(':'))
        .filter(|(device_id, state_hash)| is_device_id(device_id) && is_state_hash(state_hash))
        .map_or(ArtifactSigner::Root, |(device_id, state_hash)| {
            ArtifactSigner::Device {
                device_id,
                state_hash,
            }
        })
}

/// The name a device signs under while `state_hash` is its chain head, or
/// `None` when the device id or the state hash is malformed.
#[must_use]
pub fn device_signer_name(device_id: &str, state_hash: &str) -> Option<String> {
    (is_device_id(device_id) && is_state_hash(state_hash))
        .then(|| format!("device:{device_id}:{state_hash}"))
}

/// Whether two signed device names designate the same signing authority: any
/// two root names match (container events use `signing-key:<fingerprint>`
/// while policy states may use `root`), whereas a device signer name must
/// match exactly.
#[must_use]
pub fn same_artifact_signer_device(left: &str, right: &str) -> bool {
    let both_root = parse_artifact_signer(left) == ArtifactSigner::Root
        && parse_artifact_signer(right) == ArtifactSigner::Root;
    both_root || left == right
}

//! A state with the private-to-the-user artifacts it commits to:
//! `userDeviceStateBundle.ts` of `@tearleads/crypto`.

use super::envelopes::{
    UserKeyEnvelope, normalize_user_key_envelopes, user_key_envelopes_matching_state,
};
use super::keyring::SealedUserKeyring;
use super::link::UserDeviceStateLink;
use super::state::UserDeviceState;
use crate::keying::reader::assert_exact_keys;
use crate::keying::{JsValue, KeyingResult};

/// The envelopes and keyring a state commits to, in canonical form.
#[derive(Debug, Clone, PartialEq)]
pub struct HeadArtifacts {
    /// The key envelopes, device envelopes by device id and then recovery.
    pub key_envelopes: Vec<UserKeyEnvelope>,
    /// The sealed keyring; `None` at key epoch 1.
    pub sealed_user_keyring: Option<SealedUserKeyring>,
}

/// A bundle is its link, its key envelopes, and its sealed keyring, and
/// nothing else. A bundle at its limits is longer than one artifact may be,
/// so its three parts cross apart; `shell` is the bundle with each part's
/// value left out, which is all this reads.
///
/// # Errors
///
/// `invalid_shape` for a bundle that is no plain object or has other keys.
pub fn assert_bundle_shape(shell: JsValue<'_>) -> KeyingResult<()> {
    assert_exact_keys(
        shell,
        &["keyEnvelopes", "link", "sealedUserKeyring"],
        "user device state bundle",
    )
    .map(|_| ())
}

/// `verifyUserDeviceHeadArtifacts`: the envelopes and keyring served for
/// `head` are the ones it signs.
///
/// # Errors
///
/// The envelopes' refusal, then the keyring's.
pub fn head_artifacts(
    head: &UserDeviceState,
    key_envelopes: JsValue<'_>,
    sealed_user_keyring: JsValue<'_>,
) -> KeyingResult<HeadArtifacts> {
    Ok(HeadArtifacts {
        key_envelopes: user_key_envelopes_matching_state(head, key_envelopes)?,
        sealed_user_keyring: SealedUserKeyring::matching_state(head, sealed_user_keyring)?,
    })
}

/// `normalizeUserDeviceStateBundle`: a bundle's parts in canonical form,
/// without verifying them: what two submissions of one bundle have in common
/// however their arrays were ordered.
///
/// # Errors
///
/// The bundle's refusal, then its link's, its envelopes', and its keyring's.
pub fn normalize_bundle<'t>(
    shell: JsValue<'_>,
    link: JsValue<'t>,
    key_envelopes: JsValue<'_>,
    sealed_user_keyring: JsValue<'_>,
) -> KeyingResult<(UserDeviceStateLink<'t>, HeadArtifacts)> {
    assert_bundle_shape(shell)?;
    let link = UserDeviceStateLink::normalize(link)?;
    let key_envelopes = normalize_user_key_envelopes(key_envelopes)?;
    let sealed_user_keyring = if sealed_user_keyring.is_null() {
        None
    } else {
        Some(SealedUserKeyring::normalize(sealed_user_keyring)?)
    };
    Ok((
        link,
        HeadArtifacts {
            key_envelopes,
            sealed_user_keyring,
        },
    ))
}

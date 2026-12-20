//! Finds out what became of a key rotation whose answer never arrived.
//!
//! Removing a device and rotating the user's key mark the new key epoch before
//! the request is sent. An app that closes before the answer comes still has the
//! marker when it starts again, but not the new key, and cannot tell whether the
//! server took the change. Its own device chain says so.

use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, clear_pending_personal_org_rotation,
    get_user_device_enrollment, read_pending_personal_org_rotation,
};

use super::device_chain_pins::pinned_root_keys;
use super::device_enrollment::decode_key_epoch_secrets;
use super::enrolled_signer::read_newest_enrollment;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;

/// How long after its marker a request may still reach the server. The page gives
/// up on a request after 30 seconds; the rest is for one that waits on the way.
const REQUEST_LIFETIME_MS: i64 = 120_000;

/// What became of the key rotation that this install has marked.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UnansweredRotation {
    /// None is marked any more, or this install holds the key that was marked.
    Settled,
    /// The server does not have it, but the request may still be on its way.
    Open,
    /// Another device has removed this one; its keys are gone.
    Removed,
}

fn holds_key_epoch(row: &UserDeviceEnrollment, key_epoch: i64) -> Result<bool, SyncError> {
    let held = decode_key_epoch_secrets(&row.key_epoch_secrets)?.len();
    Ok(i64::try_from(held).is_ok_and(|held| held >= key_epoch))
}

/// Settles the marked key rotation of `user_id` by the user's device chain. Sends
/// nothing if none is marked or if this install holds the marked key already.
///
/// The marker stays while the chain cannot be read. It goes once the chain shows
/// that the server never took the change and that no request can still bring it.
///
/// # Errors
/// Returns [`SyncError`] if the chain cannot be read and verified, or on a
/// storage error.
pub fn settle_unanswered_rotation<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    user_id: &str,
    now_epoch_ms: i64,
    now_iso: &str,
) -> Result<UnansweredRotation, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let Some(marker) = read_pending_personal_org_rotation(storage, &api_origin, user_id)? else {
        return Ok(UnansweredRotation::Settled);
    };
    let Some(row) = get_user_device_enrollment(storage, &api_origin, user_id)?
        .filter(|row| row.status == DeviceEnrollmentStatus::Enrolled)
    else {
        return Ok(UnansweredRotation::Settled);
    };
    if holds_key_epoch(&row, marker.target_key_epoch)? {
        return Ok(UnansweredRotation::Settled);
    }
    let (root_signing, root_recovery) = pinned_root_keys(storage, &api_origin, user_id)?;
    let roots = (root_signing.as_slice(), root_recovery.as_slice());
    let newest = read_newest_enrollment(storage, client, crypto, user_id, roots, &row, now_iso)?;
    let outcome = if newest.status == DeviceEnrollmentStatus::Enrolled {
        if holds_key_epoch(&newest, marker.target_key_epoch)? {
            return Ok(UnansweredRotation::Settled);
        }
        // A clock that was moved back must not keep the marker for good.
        let age =
            parse_iso_timestamp_ms(&marker.updated_at).and_then(|at| now_epoch_ms.checked_sub(at));
        if age.is_some_and(|age| (0..REQUEST_LIFETIME_MS).contains(&age)) {
            return Ok(UnansweredRotation::Open);
        }
        UnansweredRotation::Settled
    } else {
        UnansweredRotation::Removed
    };
    let _ = clear_pending_personal_org_rotation(
        storage,
        &api_origin,
        user_id,
        marker.target_key_epoch,
    )?;
    Ok(outcome)
}

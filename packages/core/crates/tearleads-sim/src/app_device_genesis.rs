//! Founding device registration (genesis v1) for [`crate::app_device::AppDevice`].

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_engine::auth::device_enrollment::{
    author_genesis_device_state, commit_device_state_bundle, persist_genesis_device_enrollment,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::http::SyncHttpClient;

use crate::app_device::AppUser;
use crate::error::SimError;
use crate::server_http::SIM_API_ORIGIN;
use crate::server_org_read_model::{FoundingOrgSeed, SimOrgReadModel};

/// Commits genesis (v1) of `user`'s device chain and records the founding
/// device's self-pin, checkpoint, `Enrolled` row, founding principal policies,
/// and v6 organization read-model snapshot in `db`, mirroring production
/// `POST /auth/register`.
pub(crate) fn register_genesis_device<S, H, K, R>(
    db: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    user: &AppUser,
    device_name: &str,
    now_iso: &str,
) -> Result<SimOrgReadModel, SimError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let genesis = author_genesis_device_state(
        &PureRustBulkCrypto,
        rng,
        &user.user_id,
        &user.root_keys,
        Some(device_name),
        None,
        now_iso,
    )?;
    commit_device_state_bundle(db, client, &genesis.bundle)?;
    let _ = persist_genesis_device_enrollment(
        db,
        SIM_API_ORIGIN,
        &user.user_id,
        &user.root_keys,
        &genesis,
        now_iso,
    )?;
    let org_model = SimOrgReadModel::build_founding(
        db,
        rng,
        &user.user_id,
        &user.organization_id,
        &FoundingOrgSeed {
            root_keys: &user.root_keys,
            genesis_device_state_hash: &genesis.bundle.state_hash,
            epoch1_secret: &genesis.epoch1_secret,
            now_iso,
        },
    )?;
    org_model.persist_in_db(db)?;
    Ok(org_model)
}

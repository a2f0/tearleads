//! Looks into deletions that an earlier build may have recorded wrongly, before the
//! documents of an account are listed.

use std::collections::BTreeSet;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::false_deletions::list_contradicted_deletions;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::coordinator::{SyncLaneExecutor, SyncLanePorts};
use tearleads_engine::sync::false_deletions::DoubtfulCheckTarget;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::AccountBlobStore;

use crate::error::CliError;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};

impl CliSyncSession {
    /// Asks each of `organization_ids` once who founded it, if a document that this
    /// device verified there is recorded as deleted in another organization. A record
    /// that turns out to be false is taken back, and its folders are listed anew.
    ///
    /// # Errors
    /// Returns [`CliError`] if a request or the storage fails. An answer that does not
    /// hold changes nothing and is no error.
    pub(crate) fn check_doubtful_deletions<S, H, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        organization_ids: &BTreeSet<String>,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut unasked = organization_ids.clone();
        // One answer settles every record of its organization, so they are read again.
        while let Some(doubtful) = list_contradicted_deletions(storage)?
            .into_iter()
            .find(|it| unasked.remove(&it.known_organization_id))
        {
            SyncLaneExecutor::<S, H, AccountBlobStore, _, K, R>::check_doubtful_deletions(
                &mut self.executor,
                SyncLanePorts {
                    storage,
                    client,
                    crypto: &PureRustBulkCrypto,
                    rng,
                    held_citations: &mut self.held_citations,
                },
                DoubtfulCheckTarget {
                    app_kind: DOCUMENTS_APP_KIND,
                    local_id: "",
                    document_id: &doubtful.document_id,
                    organizations: vec![doubtful.known_organization_id],
                    now_iso,
                },
            )?;
        }
        Ok(())
    }
}

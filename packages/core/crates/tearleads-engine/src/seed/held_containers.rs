//! The containers that an online seeding run has read and reuses.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, VerifiedWriterProjection};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_projection_checkpoints::container_projection_is_current;
use crate::sync::{SyncError, WriterKeyMap};

use super::resilience::{
    fetch_container_projection_warming_into, warm_projection_signers, with_warmed_signers,
};

/// The copy in `held`, or one that the server sends if there is none or this
/// device has verified a newer state since, verified against `ctx` while
/// reusing and updating `warmed_slot` so newly enrolled pinned-user device
/// chains are fetched and verified at most once across repeated reads.
pub(super) fn current_container_projection<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    held: &mut BTreeMap<String, Value>,
    container_id: &str,
    ctx: &ContainerMutationContext<'_>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<VerifiedWriterProjection, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(copy) = held.get(container_id)
        && container_projection_is_current(
            storage,
            crate::sync::ServedProjectionRef::from_wire(copy),
        )?
    {
        warm_projection_signers(storage, sync_client, copy, ctx, warmed_slot)?;
        let warmed_ctx = with_warmed_signers(ctx, warmed_slot.as_ref());
        return VerifiedWriterProjection::accept(storage, &warmed_ctx, copy.clone());
    }
    let verified = fetch_container_projection_warming_into(
        storage,
        sync_client,
        held_citations,
        container_id,
        ctx,
        warmed_slot,
    )?;
    let _ = held.insert(container_id.to_owned(), verified.as_value().clone());
    Ok(verified)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use tearleads_client::ports::HttpRequest;
    use tearleads_core::canonical::StringMap;

    use super::*;
    use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
    use crate::sync::tests::sync_container_stale_projection_helpers::World;
    use crate::sync::tests::sync_container_test_helpers::{
        DynamicMockHttp, authed_mock_client, make_ctx, signer_keys_for,
    };
    use crate::test_support::FixedClock;

    #[test]
    fn a_held_container_is_read_again_only_once_it_is_stale() {
        let mut world = World::up_to_date();
        let (keys, none) = (world.alice.caller_keys(), StringMap::new());
        let (groups, signers) = (StringMap::new(), signer_keys_for(&[&world.alice]));
        let ctx = make_ctx(&world.alice, &keys, &none, &groups, &signers);
        for (copy, queries) in [
            (None, 1),
            (Some(&world.shared), 1),
            (Some(&world.current), 0),
        ] {
            let mut held: BTreeMap<_, _> = copy
                .map(|copy| ("ctr-root".to_owned(), copy.clone()))
                .into_iter()
                .collect();
            let mut http = DynamicMockHttp::new(|_: &HttpRequest| {
                encode_container_query_response(&[&world.current])
            });
            let clock = FixedClock(2_000);
            let found = current_container_projection(
                &mut world.db,
                &mut authed_mock_client(&mut http, &clock),
                &mut HeldProjectionCitations::default(),
                &mut held,
                "ctr-root",
                &ctx,
                &mut None,
            )
            .unwrap();
            let current = world.current.pointer("/path/0/manifestHash");
            assert!(current.is_some());
            assert_eq!(found.as_value().pointer("/path/0/manifestHash"), current);
            assert_eq!(&held["ctr-root"], found.as_value());
            assert_eq!(http.requests.len(), queries);
        }

        // A current held copy still verifies against `ctx` and refuses missing signers
        // without issuing a network read.
        let empty_signers = crate::sync::WriterKeyMap::new();
        let unpinned = make_ctx(&world.alice, &keys, &none, &groups, &empty_signers);
        let mut held = BTreeMap::from([("ctr-root".to_owned(), world.current.clone())]);
        let mut http = DynamicMockHttp::new(|_: &HttpRequest| {
            encode_container_query_response(&[&world.current])
        });
        let err = current_container_projection(
            &mut world.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &mut HeldProjectionCitations::default(),
            &mut held,
            "ctr-root",
            &unpinned,
            &mut None,
        )
        .unwrap_err();
        assert!(
            crate::sync::mutations::is_missing_projection_signer(&err),
            "unexpected error: {err:?}"
        );
        assert_eq!(http.requests.len(), 0);
    }
}

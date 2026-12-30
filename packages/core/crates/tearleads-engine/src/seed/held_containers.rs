//! The containers that an online seeding run has read and reuses.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, fetch_single_container_projection};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_projection_checkpoints::container_projection_is_current;

/// The copy in `held`, or one that the server sends if there is none or this
/// device has verified a newer state since.
pub(super) fn current_container_projection<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    held: &mut BTreeMap<String, Value>,
    container_id: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(copy) = held.get(container_id)
        && container_projection_is_current(storage, copy)?
    {
        return Ok(copy.clone());
    }
    let fetched =
        fetch_single_container_projection(storage, sync_client, held_citations, container_id, ctx)?;
    let _ = held.insert(container_id.to_owned(), fetched.clone());
    Ok(fetched)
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
            )
            .unwrap();
            let current = world.current.pointer("/path/0/manifestHash");
            assert!(current.is_some());
            assert_eq!(found.pointer("/path/0/manifestHash"), current);
            assert_eq!(held["ctr-root"], found);
            assert_eq!(http.requests.len(), queries);
        }
    }
}

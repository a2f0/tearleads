//! Bounded, scoped projection-cache eviction log for
//! [`super::executor::DefaultSyncLaneExecutor`].
//!
//! Tracks recent global, per-container, and per-document cache evictions so an
//! in-flight `document.placement` tape replay only suppresses immediate refusal
//! reconciliation when its own document or a container on its verified server
//! path was evicted mid-replay, and replays only matching evictions on commit.

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use serde_json::Value;

use super::executor_doc_adopt_move::extract_adopted_manifest_meta;
use super::held_placements::KnownHolds;

const MAX_RECENT_EVICTIONS: usize = 64;

#[derive(Clone)]
enum CacheEvictionScope {
    Global,
    Containers(StringSet),
    Documents(StringSet),
}

pub(super) enum EvictionReplayBatch {
    None,
    ClearAll,
    Selective {
        containers: StringSet,
        documents: StringSet,
    },
}

#[derive(Clone, Default)]
pub(super) struct ProjectionCacheState {
    pub(super) eviction_epoch: u64,
    recent_evictions: VecDeque<(u64, CacheEvictionScope)>,
    pub(super) replay_eviction_since: Option<u64>,
    pub(super) trust_commit_epoch: u64,
    pub(super) known_holds: KnownHolds,
}

impl ProjectionCacheState {
    fn push_eviction(&mut self, scope: CacheEvictionScope) {
        self.eviction_epoch = self.eviction_epoch.wrapping_add(1);
        if self.recent_evictions.len() >= MAX_RECENT_EVICTIONS {
            let _ = self.recent_evictions.pop_front();
        }
        self.recent_evictions
            .push_back((self.eviction_epoch, scope));
    }

    pub(super) fn record_global(&mut self) {
        self.push_eviction(CacheEvictionScope::Global);
    }

    pub(super) fn record_containers(&mut self, container_ids: &StringSet) {
        self.push_eviction(CacheEvictionScope::Containers(container_ids.clone()));
    }

    pub(super) fn record_documents(&mut self, document_ids: &StringSet) {
        self.push_eviction(CacheEvictionScope::Documents(document_ids.clone()));
    }

    pub(super) fn evictions_since(&self, since_epoch: u64) -> EvictionReplayBatch {
        if self.eviction_epoch == since_epoch {
            return EvictionReplayBatch::None;
        }
        let Some((oldest_epoch, _)) = self.recent_evictions.front() else {
            return EvictionReplayBatch::ClearAll;
        };
        if self.eviction_epoch < since_epoch || *oldest_epoch > since_epoch.saturating_add(1) {
            return EvictionReplayBatch::ClearAll;
        }
        let mut containers = StringSet::new();
        let mut documents = StringSet::new();
        for (epoch, scope) in &self.recent_evictions {
            if *epoch <= since_epoch {
                continue;
            }
            match scope {
                CacheEvictionScope::Global => return EvictionReplayBatch::ClearAll,
                CacheEvictionScope::Containers(cids) => containers.extend(cids.iter().cloned()),
                CacheEvictionScope::Documents(dids) => documents.extend(dids.iter().cloned()),
            }
        }
        EvictionReplayBatch::Selective {
            containers,
            documents,
        }
    }

    pub(super) fn was_doc_projection_evicted_since(
        &self,
        since_epoch: u64,
        document_id: &str,
        projection: &Value,
    ) -> bool {
        match self.evictions_since(since_epoch) {
            EvictionReplayBatch::None => false,
            EvictionReplayBatch::ClearAll => true,
            EvictionReplayBatch::Selective {
                containers,
                documents,
            } => {
                if documents.contains(document_id) {
                    return true;
                }
                if containers.is_empty() {
                    return false;
                }
                let path_cids = extract_doc_projection_path_container_ids(projection);
                path_cids.is_empty() || path_cids.iter().any(|cid| containers.contains(cid))
            }
        }
    }
}

pub(super) fn extract_doc_projection_path_container_ids(projection: &Value) -> StringSet {
    let mut ids = StringSet::new();
    let (linked, _, _) = extract_adopted_manifest_meta(projection, "");
    for cid in linked {
        if !cid.is_empty() {
            let _ = ids.insert(cid);
        }
    }
    for field in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
        let Some(entries) = projection.get(field).and_then(Value::as_array) else {
            continue;
        };
        for entry in entries {
            if let Some(cid) = entry.get("containerId").and_then(Value::as_str)
                && !cid.is_empty()
            {
                let _ = ids.insert(cid.to_owned());
            }
            if let Some(path) = entry.get("path").and_then(Value::as_array) {
                for bundle in path {
                    if let Some(cid) = bundle
                        .get("state")
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        && !cid.is_empty()
                    {
                        let _ = ids.insert(cid.to_owned());
                    }
                }
            }
        }
    }
    ids
}

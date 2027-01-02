//! Bounded, scoped projection-cache eviction log for
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].
//!
//! Tracks recent global, per-container, and per-document cache evictions so an
//! in-flight `document.placement` tape replay only suppresses immediate refusal
//! reconciliation when its own document or a container on its verified server
//! path was evicted mid-replay, and replays only matching evictions on commit.

use std::collections::VecDeque;
use tearleads_core::canonical::{StringMap, StringSet};

use serde_json::Value;

use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::parse::doc_parse::extract_doc_projection_path_container_ids;

const MAX_RECENT_EVICTIONS: usize = 64;

#[derive(Clone)]
enum CacheEvictionScope {
    Global,
    Containers(StringSet),
    Documents(StringSet),
}

pub(in crate::sync) enum EvictionReplayBatch {
    None,
    ClearAll,
    Selective {
        containers: StringSet,
        documents: StringSet,
    },
}

#[derive(Clone, Default)]
pub(in crate::sync) struct ProjectionCacheState {
    pub(in crate::sync) eviction_epoch: u64,
    recent_evictions: VecDeque<(u64, CacheEvictionScope)>,
    pub(in crate::sync) replay_eviction_since: Option<u64>,
    pub(in crate::sync) trust_commit_epoch: u64,
}

/// What an executor held when a workflow began.
///
/// A realtime message can make the executor forget a folder or a document while the
/// server answers. A workflow that starts over after every answer would then ask for
/// something else than before, and fail although the server has done what it asked.
/// To go by what it held is safe: the server refuses what is out of date, as it does
/// if the message comes a moment later. Pinning relies on nothing else adding to these
/// copies meanwhile: a delete or purge runs alone, and beside a queued change run only
/// reads and one listing crawl, which at most make the executor forget.
#[derive(Clone, Debug)]
pub struct PinnedProjections {
    containers: StringMap<Value>,
    documents: StringMap<Value>,
    eviction_epoch: u64,
}

impl DefaultSyncLaneExecutor {
    /// Takes down what this executor holds now.
    #[must_use]
    pub fn pin_projections(&self) -> PinnedProjections {
        PinnedProjections {
            containers: self.verified_container_projections.clone(),
            documents: self.verified_doc_projections.clone(),
            eviction_epoch: self.cache_eviction_epoch(),
        }
    }

    /// Goes back to what was held when the workflow began. Until the release, a refused
    /// change is not settled by a copy that the device was told to forget since.
    pub fn restore_pinned_projections(&mut self, pinned: &PinnedProjections) {
        if self.cache_eviction_epoch() != pinned.eviction_epoch {
            self.verified_container_projections = pinned.containers.clone();
            self.verified_doc_projections = pinned.documents.clone();
        }
        self.projection_cache_state.replay_eviction_since = Some(pinned.eviction_epoch);
    }

    /// Forgets what the device was told to forget since the workflow began.
    pub fn release_pinned_projections(&mut self, pinned: &PinnedProjections) {
        self.projection_cache_state.replay_eviction_since = None;
        self.replay_evictions_since(pinned.eviction_epoch);
    }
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

    pub(in crate::sync) fn record_global(&mut self) {
        self.push_eviction(CacheEvictionScope::Global);
    }

    pub(in crate::sync) fn record_containers(&mut self, container_ids: &StringSet) {
        self.push_eviction(CacheEvictionScope::Containers(container_ids.clone()));
    }

    pub(in crate::sync) fn record_documents(&mut self, document_ids: &StringSet) {
        self.push_eviction(CacheEvictionScope::Documents(document_ids.clone()));
    }

    pub(in crate::sync) fn evictions_since(&self, since_epoch: u64) -> EvictionReplayBatch {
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

    pub(in crate::sync) fn was_doc_projection_evicted_since(
        &self,
        since_epoch: u64,
        document_id: &str,
        projection: VerifiedDocumentHeadRef<'_>,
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

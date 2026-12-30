//! Server hint routing and container-interest ack/declaration helpers for
//! [`crate::sync::transport::realtime::RealtimeController`].

use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{WebSocketFrame, WebSocketPort};
use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState};

use crate::sync::SyncError;
use crate::sync::transport::realtime::RealtimeController;
use crate::sync::transport::realtime_interest::{
    ContainerDeclKind, InterestContainerNode, RealtimeConnectionState, RealtimeEffects,
    RealtimeOutcomeKind, encode_container_decl,
};
use crate::sync::transport::ws_codec::{
    DocumentMutationHintKind, MAX_WS_KNOWN_CONTAINERS, WsServerMessage,
};

#[derive(Clone, Copy)]
pub(in crate::sync) struct ContainersAck<'a> {
    pub(in crate::sync) declaration_id: &'a str,
    pub(in crate::sync) accepted_ids: &'a [String],
    pub(in crate::sync) memberships_revision: Option<&'a str>,
}

impl RealtimeController {
    pub(in crate::sync) fn handle_containers_ack<W, F>(
        &mut self,
        ws: &mut W,
        ack: ContainersAck<'_>,
        tree_ready: bool,
        load_nodes: F,
        effects: &mut RealtimeEffects,
    ) -> Result<(), SyncError>
    where
        W: WebSocketPort + ?Sized,
        F: FnOnce() -> Result<Vec<InterestContainerNode>, SyncError>,
    {
        let (processed, retry) = self.pending_acks.apply_ack(
            ack.declaration_id,
            ack.accepted_ids,
            &mut self.declared_containers,
            self.tree_generation,
        );
        if !processed {
            return Ok(());
        }
        if let RealtimeConnectionState::DeclaringInitial {
            attempt,
            declaration_id: ref expected_id,
            ..
        } = self.state
            && expected_id == ack.declaration_id
        {
            let proposed_wait_id = self.next_wait_id;
            self.next_wait_id = self.next_wait_id.saturating_add(1);
            let _ = self.record_catch_up_event(&CatchUpEvent::Acknowledged {
                wait_id: proposed_wait_id,
            });
            let active_wait_id = match &self.catch_up {
                CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => {
                    p.listings.wait_id
                }
                CatchUpState::Overdue(l) => l.wait_id,
                CatchUpState::Idle => proposed_wait_id,
            };
            self.state = RealtimeConnectionState::Acknowledged {
                attempt,
                wait_id: active_wait_id,
            };
            self.reconnect.on_acknowledged();
            effects.outcome = RealtimeOutcomeKind::InitialAcknowledged;
            effects.crawl_root_lane = true;
            let revision_matches = matches!(
                (
                    self.applied_memberships_revision.as_deref(),
                    ack.memberships_revision,
                ),
                (Some(held), Some(ack_rev)) if held == ack_rev
            );
            if !revision_matches {
                effects.refresh_organization_memberships = true;
            }
        }
        if retry || self.pending_acks.take_resync_requested() {
            let nodes = load_nodes()?;
            self.sync_interest(ws, &nodes, tree_ready)?;
        }
        Ok(())
    }

    pub(in crate::sync) fn send_container_decl<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        kind: ContainerDeclKind,
        container_ids: &[String],
    ) -> Result<String, SyncError> {
        let bounded: Vec<String> = container_ids
            .iter()
            .take(MAX_WS_KNOWN_CONTAINERS)
            .cloned()
            .collect();
        let decl_id = self.alloc_declaration_id("container-interest");
        let memberships_revision = matches!(kind, ContainerDeclKind::Initial)
            .then(|| self.applied_memberships_revision.as_deref())
            .flatten();
        let encoded = encode_container_decl(kind, &decl_id, &bounded, memberships_revision)?;
        ws.send(WebSocketFrame::Text(encoded))?;
        self.pending_acks
            .register(&decl_id, &bounded, self.tree_generation);
        Ok(decl_id)
    }
}

fn apply_container_mutation_hint(
    container_id: String,
    event_type: &str,
    parent_id: Option<String>,
    previous_parent_id: Option<String>,
    effects: &mut RealtimeEffects,
) {
    if event_type != "container.create" {
        effects
            .evict_writer_projection_container_ids
            .insert(container_id.clone());
    }
    effects.reconcile_container_ids.insert(container_id);
    if let Some(pid) = parent_id {
        effects.reconcile_container_ids.insert(pid);
    } else {
        effects.crawl_root_lane = true;
    }
    if let Some(prev) = previous_parent_id {
        effects.reconcile_container_ids.insert(prev);
    }
}

pub(in crate::sync) fn apply_server_hint_message(
    msg: WsServerMessage,
    effects: &mut RealtimeEffects,
) {
    match msg {
        WsServerMessage::KnownContainersAck { .. }
        | WsServerMessage::ResyncRequired { .. }
        | WsServerMessage::KnownOrganizationsAck { .. }
        | WsServerMessage::UserRegistered { .. } => {}
        WsServerMessage::OrganizationReadModelChanged {
            organization_id,
            cursor,
        } => {
            effects
                .organization_read_model_cursors
                .insert(organization_id, cursor);
        }
        WsServerMessage::OrganizationReadModelAccessRevoked { organization_id } => {
            effects
                .organization_read_model_revoked
                .insert(organization_id);
        }
        WsServerMessage::DocumentUpdateCreated {
            container_ids,
            document_id,
            update_ids,
            attachment_repair,
        } => {
            if let Some(set) = effects
                .sync_document_containers
                .get_or_insert_with(&document_id, StringSet::new)
            {
                set.extend(container_ids);
            }
            if attachment_repair {
                effects.repair_attachment_document_ids.insert(document_id);
            } else {
                if update_ids.is_empty() {
                    effects
                        .attachment_changed_document_ids
                        .insert(document_id.clone());
                }
                effects.sync_document_ids.insert(document_id);
            }
        }
        WsServerMessage::DocumentMutationCreated {
            container_ids,
            document_id,
            event_type,
        } => {
            effects.reconcile_container_ids.extend(container_ids);
            match event_type {
                DocumentMutationHintKind::Purge => {
                    effects.purge_hint_document_ids.insert(document_id);
                }
                DocumentMutationHintKind::Unlink | DocumentMutationHintKind::Link => {
                    effects.evict_doc_projection_ids.insert(document_id);
                }
            }
        }
        WsServerMessage::ContainerMutationCreated {
            container_id,
            event_type,
            parent_id,
            previous_parent_id,
            ..
        } => apply_container_mutation_hint(
            container_id,
            &event_type,
            parent_id,
            previous_parent_id,
            effects,
        ),
        WsServerMessage::ContainerChildrenChanged { container_ids } => {
            effects.reconcile_container_ids.extend(container_ids);
        }
        WsServerMessage::ContainerPathChanged { container_ids } => {
            effects
                .evict_writer_projection_container_ids
                .extend(container_ids);
        }
        WsServerMessage::SharedWithYou { .. } => {
            effects.crawl_root_lane = true;
        }
        WsServerMessage::OrganizationMembershipsChanged { .. } => {
            effects.refresh_organization_memberships = true;
        }
        WsServerMessage::UserKeyEpochChanged { user_id, key_epoch } => {
            let next = effects
                .user_key_epochs
                .get(&user_id)
                .copied()
                .unwrap_or(0)
                .max(key_epoch);
            let _ = effects.user_key_epochs.insert(user_id, next);
        }
    }
}

#[cfg(test)]
#[path = "ws_codec_key_epoch_tests.rs"]
mod key_epoch_tests;

//! Deterministic in-memory [`WebSocketPort`] backed by [`SimServer`]'s per-device
//! WebSocket mailbox, supporting controlled frame delivery, reordering,
//! duplication, drops, and abrupt disconnects.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort, WebSocketState};

use crate::server_account::SimAccount;
use crate::server_types::SimServer;

/// Deterministic WebSocket port connecting one [`crate::device::SimDevice`] to [`SimServer`].
#[derive(Debug)]
pub struct SimWebSocketPort {
    device_id: String,
    server: Arc<Mutex<SimServer>>,
    state: WebSocketState,
    connected_urls: Vec<String>,
}

impl SimWebSocketPort {
    /// Creates a disconnected WebSocket port for `device_id`.
    #[must_use]
    pub fn new(device_id: String, server: Arc<Mutex<SimServer>>) -> Self {
        Self {
            device_id,
            server,
            state: WebSocketState::Closed,
            connected_urls: Vec::new(),
        }
    }

    /// Transitions a `Connecting` socket to `Open` (simulating TCP/WS handshake completion).
    pub fn complete_handshake(&mut self) -> bool {
        if self.state != WebSocketState::Connecting {
            return false;
        }
        self.state = WebSocketState::Open;
        if let Ok(mut srv) = self.server.lock() {
            srv.ws_sessions
                .entry(self.device_id.clone())
                .or_default()
                .connected = true;
        }
        true
    }

    /// Abruptly closes this socket from the network side.
    pub fn force_drop(&mut self) {
        self.state = WebSocketState::Closed;
        if let Ok(mut srv) = self.server.lock()
            && let Some(sess) = srv.ws_sessions.get_mut(&self.device_id)
        {
            sess.connected = false;
            sess.declared_containers.clear();
            sess.declared_organization = None;
            sess.outbound_frames.clear();
            sess.withheld_acks.clear();
            sess.observed_client_frames.clear();
        }
    }

    /// Pops the next queued server-to-client text frame, if open and non-empty.
    #[must_use]
    pub fn pop_next_server_frame(&self) -> Option<WebSocketFrame> {
        if self.state != WebSocketState::Open {
            return None;
        }
        let mut srv = self.server.lock().ok()?;
        let sess = srv.ws_sessions.get_mut(&self.device_id)?;
        sess.outbound_frames.pop_front().map(WebSocketFrame::Text)
    }

    /// All URLs connected by this port (for ticket/audit assertions).
    #[must_use]
    pub fn connected_urls(&self) -> &[String] {
        &self.connected_urls
    }
}

impl WebSocketPort for SimWebSocketPort {
    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        let mut srv = self
            .server
            .lock()
            .map_err(|_| PortError::Io("sim server lock poisoned".to_owned()))?;
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Network(
                "simulated network partition on ws.connect".to_owned(),
            ));
        }
        let Some(ticket) = url.split("ticket=").nth(1) else {
            return Err(PortError::Io("missing ws ticket query".to_owned()));
        };
        let Some(user_id) = srv.ws_tickets.remove(ticket) else {
            return Err(PortError::Io("invalid or reused ws ticket".to_owned()));
        };
        srv.ws_sessions
            .entry(self.device_id.clone())
            .or_default()
            .user_id = user_id;
        self.connected_urls.push(url.to_owned());
        self.state = WebSocketState::Connecting;
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        if self.state != WebSocketState::Open {
            return Err(PortError::Io("websocket not open".to_owned()));
        }
        let WebSocketFrame::Text(text) = frame else {
            return Err(PortError::Io("binary frame unsupported".to_owned()));
        };
        let mut srv = self
            .server
            .lock()
            .map_err(|_| PortError::Io("sim server lock poisoned".to_owned()))?;
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Io(
                "simulated network partition on ws.send".to_owned(),
            ));
        }
        srv.receive_client_frame(&self.device_id, &text);
        Ok(())
    }

    fn close(&mut self, _code: Option<u16>, _reason: Option<&str>) {
        self.force_drop();
    }

    fn state(&self) -> WebSocketState {
        self.state
    }
}

fn declared_ids(frame: &Value, field: &str) -> Vec<String> {
    frame
        .get(field)
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

impl SimServer {
    /// Whether a device that declared `interest` is hinted about `container_id`.
    /// Like the real router, a declared folder covers everything below it that
    /// is not revoked.
    fn is_covered(&self, container_id: &str, interest: &BTreeSet<String>) -> bool {
        let mut folder = self.containers.get(container_id);
        let mut depth = 0;
        while let Some(current) =
            folder.filter(|folder| !folder.revoked && depth <= self.containers.len())
        {
            if interest.contains(&current.id) {
                return true;
            }
            depth += 1;
            folder = current
                .parent_id
                .as_ref()
                .and_then(|parent| self.containers.get(parent));
        }
        false
    }

    /// Sends a serialized frame to every connected device of `user_id` that is
    /// not dropping hints.
    fn push_frame_to_user(&mut self, user_id: &str, frame: &Value) {
        let text = frame.to_string();
        for (device_id, session) in &mut self.ws_sessions {
            if !session.connected
                || session.user_id != user_id
                || self.faults.lost_hint_devices.contains(device_id)
            {
                continue;
            }
            session.outbound_frames.push_back(text.clone());
        }
    }

    /// Sends a per-recipient frame built from the subset of `candidate_containers`
    /// covered by each connected non-author device's declared container interest.
    fn push_frame_to_covering_devices<F>(
        &mut self,
        candidate_containers: &[String],
        author_device_id: &str,
        build_frame: F,
    ) where
        F: Fn(&[String]) -> Value,
    {
        let mut hints = Vec::new();
        for (device_id, session) in &self.ws_sessions {
            if !session.connected
                || device_id == author_device_id
                || self.faults.lost_hint_devices.contains(device_id)
            {
                continue;
            }
            let covered: Vec<String> = candidate_containers
                .iter()
                .filter(|id| self.is_covered(id, &session.declared_containers))
                .cloned()
                .collect();
            if !covered.is_empty() {
                hints.push((device_id.clone(), build_frame(&covered).to_string()));
            }
        }
        for (device_id, hint) in hints {
            if let Some(session) = self.ws_sessions.get_mut(&device_id) {
                session.outbound_frames.push_back(hint);
            }
        }
    }

    /// Hints every other connected device whose interest covers a folder of the
    /// document, naming only the folders it covers.
    pub(crate) fn hint_document_update(
        &mut self,
        document_id: &str,
        update_ids: &[String],
        author_device_id: &str,
    ) {
        let Some(linked) = self
            .documents
            .get(document_id)
            .map(|document| document.linked_container_ids.clone())
        else {
            return;
        };
        self.push_frame_to_covering_devices(&linked, author_device_id, |container_ids| {
            let mut hint = json!({
                "type": "document_update_created",
                "containerIds": container_ids,
                "documentId": document_id,
            });
            if let Some(fields) = hint.as_object_mut().filter(|_| !update_ids.is_empty()) {
                fields.insert("updateIds".to_owned(), json!(update_ids));
            }
            hint
        });
    }

    /// Hints connected peers about a document link, unlink, or purge mutation
    /// (`document_mutation_created`).
    pub fn hint_document_mutation(
        &mut self,
        document_id: &str,
        container_ids: &[String],
        event_type: &str,
        author_device_id: &str,
    ) {
        self.push_frame_to_covering_devices(container_ids, author_device_id, |covered| {
            json!({
                "type": "document_mutation_created",
                "containerIds": covered,
                "documentId": document_id,
                "eventType": event_type,
            })
        });
    }

    /// Hints connected peers about a container mutation (`container_mutation_created`).
    pub fn hint_container_mutation(
        &mut self,
        container_id: &str,
        event_type: &str,
        parent_id: Option<&str>,
        previous_parent_id: Option<&str>,
        updated_at: &str,
        author_device_id: &str,
    ) {
        let mut scope = vec![container_id.to_owned()];
        scope.extend(parent_id.map(str::to_owned));
        scope.extend(previous_parent_id.map(str::to_owned));
        let frame = json!({
            "type": "container_mutation_created",
            "containerId": container_id,
            "eventType": event_type,
            "parentId": parent_id,
            "previousParentId": previous_parent_id,
            "updatedAt": updated_at,
        });
        self.push_frame_to_covering_devices(&scope, author_device_id, |_| frame.clone());
    }

    fn hint_container_ids(&mut self, kind: &str, container_ids: &[String], author_device_id: &str) {
        self.push_frame_to_covering_devices(
            container_ids,
            author_device_id,
            |covered| json!({ "type": kind, "containerIds": covered }),
        );
    }

    /// Hints connected peers that direct children of `parent_ids` changed.
    pub fn hint_container_children_changed(
        &mut self,
        parent_ids: &[String],
        author_device_id: &str,
    ) {
        self.hint_container_ids("container_children_changed", parent_ids, author_device_id);
    }

    /// Hints connected peers that the ancestry/keying path of `container_ids` changed.
    pub fn hint_container_path_changed(
        &mut self,
        container_ids: &[String],
        author_device_id: &str,
    ) {
        self.hint_container_ids("container_path_changed", container_ids, author_device_id);
    }

    /// Hints every connected device of `user_id` that a root share arrived.
    pub fn hint_shared_with_you(&mut self, user_id: &str) {
        self.push_frame_to_user(
            user_id,
            &json!({ "type": "shared_with_you", "userId": user_id }),
        );
    }

    /// Hints every connected device of `user_id` that organization memberships changed.
    pub fn hint_organization_memberships_changed(&mut self, user_id: &str) {
        self.push_frame_to_user(
            user_id,
            &json!({ "type": "organization_memberships_changed", "userId": user_id }),
        );
    }

    /// Hints connected devices of `user_id` declaring `organization_id` that read-model
    /// access was revoked.
    pub fn hint_organization_read_model_access_revoked(
        &mut self,
        user_id: &str,
        organization_id: &str,
    ) {
        let frame = json!({
            "type": "organization_read_model_access_revoked",
            "organizationId": organization_id,
        })
        .to_string();
        for (device_id, session) in &mut self.ws_sessions {
            if session.connected
                && session.user_id == user_id
                && !self.faults.lost_hint_devices.contains(device_id)
                && session.declared_organization.as_deref() == Some(organization_id)
            {
                session.outbound_frames.push_back(frame.clone());
            }
        }
    }

    /// Hints every connected device of `user_id` that a newer user key epoch is available.
    pub fn hint_user_key_epoch_changed(&mut self, user_id: &str, key_epoch: u32) {
        self.push_frame_to_user(
            user_id,
            &json!({ "type": "user_key_epoch_changed", "userId": user_id, "keyEpoch": key_epoch }),
        );
    }

    /// Sends an `organization_read_model_changed` hint to every connected
    /// device currently declaring `organization_id`.
    pub fn hint_org_read_model_changed(&mut self, organization_id: &str) {
        let Some(cursor) = self
            .org_read_models
            .get(organization_id)
            .map(crate::server_org_read_model::SimOrgReadModel::cursor)
        else {
            return;
        };
        let hint = json!({
            "type": "organization_read_model_changed",
            "organizationId": organization_id,
            "cursor": cursor,
        })
        .to_string();
        for (device_id, session) in &mut self.ws_sessions {
            if !session.connected
                || self.faults.lost_hint_devices.contains(device_id)
                || session.declared_organization.as_deref() != Some(organization_id)
            {
                continue;
            }
            session.outbound_frames.push_back(hint.clone());
        }
    }

    /// Applies one client declaration and queues its acknowledgement.
    ///
    /// An acknowledgement names only containers the server holds. Like the
    /// real gateway, it carries the membership revision only when a full
    /// declaration named the one its client holds.
    fn receive_client_frame(&mut self, device_id: &str, text: &str) {
        let session = self.ws_sessions.entry(device_id.to_owned()).or_default();
        session.observed_client_frames.push(text.to_owned());
        let Ok(frame) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let kind = frame.get("type").and_then(Value::as_str).unwrap_or("");
        let mut container_ids = declared_ids(&frame, "containerIds");
        let mut ack = match kind {
            "known_containers" | "known_containers.add" => {
                // A folder refused now is no longer covered by an earlier grant.
                let known = &mut session.declared_containers;
                known.retain(|id| kind == "known_containers.add" && !container_ids.contains(id));
                container_ids.retain(|id| self.containers.get(id).is_some_and(|c| !c.revoked));
                session
                    .declared_containers
                    .extend(container_ids.iter().cloned());
                json!({ "type": "known_containers_ack", "containerIds": container_ids })
            }
            "known_containers.remove" => {
                for id in &container_ids {
                    session.declared_containers.remove(id);
                }
                json!({ "type": "known_containers_ack", "containerIds": container_ids })
            }
            "known_organizations" => {
                let requested_org = declared_ids(&frame, "organizationIds").into_iter().next();
                let user_id = session.user_id.clone();
                let authorized = match requested_org.as_deref() {
                    None => true,
                    Some(org_id) => self.has_active_org_membership(&user_id, org_id),
                };
                let declared_org = authorized.then(|| requested_org.clone()).flatten();
                let read_model_cursor = (authorized
                    && frame.get("readModelCursor").is_some_and(Value::is_string))
                .then_some(declared_org.as_deref())
                .flatten()
                .and_then(|org_id| self.org_read_models.get(org_id))
                .map(crate::server_org_read_model::SimOrgReadModel::cursor);
                let session = self.ws_sessions.entry(device_id.to_owned()).or_default();
                session.declared_organization = declared_org;
                let mut obj = json!({
                    "type": "known_organizations_ack",
                    "organizationId": requested_org,
                    "authorized": authorized,
                });
                if let Some(cursor) = read_model_cursor
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert("readModelCursor".to_owned(), Value::String(cursor));
                }
                obj
            }
            _ => return,
        };
        let session = self.ws_sessions.entry(device_id.to_owned()).or_default();
        let revision = (kind == "known_containers"
            && frame
                .get("organizationMembershipsRevision")
                .is_some_and(Value::is_string))
        .then(|| self.accounts.get(&session.user_id))
        .flatten()
        .map(SimAccount::memberships_revision);
        let Some(fields) = ack.as_object_mut() else {
            return;
        };
        let Some(declaration_id) = frame.get("declarationId").and_then(Value::as_str) else {
            return;
        };
        fields.insert("declarationId".to_owned(), json!(declaration_id));
        if let Some(revision) = revision {
            fields.insert(
                "organizationMembershipsRevision".to_owned(),
                json!(revision),
            );
        }
        let session = self.ws_sessions.entry(device_id.to_owned()).or_default();
        if self.faults.withheld_ack_devices.contains(device_id) {
            session.withheld_acks.push_back(ack.to_string());
        } else {
            session.outbound_frames.push_back(ack.to_string());
        }
    }

    /// Sends a device the acknowledgements held back from it, and stops
    /// holding them back.
    pub fn release_acknowledgements(&mut self, device_id: &str) {
        self.faults.withheld_ack_devices.remove(device_id);
        if let Some(session) = self.ws_sessions.get_mut(device_id) {
            session.outbound_frames.append(&mut session.withheld_acks);
        }
    }
}

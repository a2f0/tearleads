//! The calls most Protobuf tests make to set a scene or to read one back, as
//! methods of their harness.

use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_proto::engine::v1::{
    DocumentOpAttribution, GetOrgReadModelRequest, GetOrgReadModelResponse,
    InspectDocumentBlameRequest, InspectDocumentBlameResponse, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, OrgReadModel, SaveDocumentRequest, SaveDocumentResponse,
    UpsertContainerRequest, UpsertContainerResponse,
};

use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_proto_dispatch::ProtoHarness;

type CallResult<T> = Result<T, Box<dyn std::error::Error>>;

impl ProtoHarness {
    pub(crate) fn save_document(
        &mut self,
        request: &SaveDocumentRequest,
    ) -> CallResult<SaveDocumentResponse> {
        self.call(
            "tearleads.engine.v1.EngineDocumentService/SaveDocument",
            request,
        )
    }

    pub(crate) fn upsert_container(
        &mut self,
        request: &UpsertContainerRequest,
    ) -> CallResult<UpsertContainerResponse> {
        self.call(
            "tearleads.engine.v1.EngineContainerService/UpsertContainer",
            request,
        )
    }

    /// What is stored of an organization, as `requester_user_id` may see it.
    pub(crate) fn org_read_model(
        &mut self,
        organization_id: &str,
        requester_user_id: Option<&str>,
    ) -> CallResult<OrgReadModel> {
        let response: GetOrgReadModelResponse = self.call(
            "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
            &GetOrgReadModelRequest {
                organization_id: organization_id.to_owned(),
                requester_user_id: requester_user_id.map(str::to_owned),
            },
        )?;
        response.read_model.ok_or_else(|| "no read model".into())
    }

    /// Who wrote each span of a document of the documents app.
    pub(crate) fn list_attribution(
        &mut self,
        local_id: &str,
    ) -> CallResult<ListDocumentAttributionResponse> {
        self.call(
            "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
            &ListDocumentAttributionRequest {
                local_id: local_id.to_owned(),
                app_kind: None,
            },
        )
    }

    /// The blame of all of a document of the documents app, as it is now.
    pub(crate) fn inspect_blame(
        &mut self,
        local_id: &str,
    ) -> CallResult<InspectDocumentBlameResponse> {
        self.call(
            "tearleads.engine.v1.EngineDocumentService/InspectDocumentBlame",
            &InspectDocumentBlameRequest {
                local_id: local_id.to_owned(),
                ..InspectDocumentBlameRequest::default()
            },
        )
    }
}

/// A folder the server lists under another, to someone who administers it. Its
/// metadata document is named for it.
pub(crate) fn listed_folder(
    id: &str,
    organization_id: &str,
    parent_id: &str,
    display_name: &str,
) -> UpsertContainerRequest {
    let listed_at = Some("2026-12-15T00:00:00.000Z".to_owned());
    UpsertContainerRequest {
        id: id.to_owned(),
        organization_id: organization_id.to_owned(),
        parent_id: Some(parent_id.to_owned()),
        metadata_document_id: Some(format!("meta-{}", id.trim_start_matches("ctr-"))),
        display_name: Some(display_name.to_owned()),
        effective_access_level: Some("admin".to_owned()),
        server_created_at: listed_at.clone(),
        server_updated_at: listed_at,
        ..UpsertContainerRequest::default()
    }
}

/// Records that Alice wrote the first `count` operations of a peer in a document.
pub(crate) fn record_alice_as_writer(
    host: &NativeCallbackHost,
    local_id: &str,
    peer_id: String,
    count: i32,
) -> CallResult<()> {
    let _ = replace_document_verified_attribution(
        &mut HostStoragePort::new(host),
        DOCUMENTS_APP_KIND,
        local_id,
        &[IncomingAttributionUpdate {
            update_id: "upd-alice-1".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T10:00:00Z".to_owned(),
            server_created_at: "2026-04-10T10:00:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan::plain(peer_id, 0, count)],
        }],
    )?;
    Ok(())
}

/// The user an operation is attributed to.
pub(crate) fn user_of(attribution: Option<&DocumentOpAttribution>) -> Option<&str> {
    attribution.map(|writer| writer.writer_user_id.as_str())
}

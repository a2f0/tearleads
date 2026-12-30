//! Route-aware selection of required [`SimTransparencyLog`] leaf indices for
//! 2xx JSON responses across all Gate 3 transparency-wired endpoints.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::transparency::TransparencyLeafKind;
use tearleads_engine::transparency::TransparencyRouteKind;

use crate::transparency::harvest::{
    compute_access_event_hash, compute_dek_bundle_hash, compute_device_state_hash,
    compute_root_pop_statement_hash, opt_str,
};
use crate::transparency::log::SimTransparencyLog;

struct LeafCollector<'a> {
    log: &'a SimTransparencyLog,
    indices: Vec<usize>,
    seen: BTreeSet<usize>,
}

impl<'a> LeafCollector<'a> {
    fn new(log: &'a SimTransparencyLog) -> Self {
        Self {
            log,
            indices: Vec::new(),
            seen: BTreeSet::new(),
        }
    }

    fn push(&mut self, kind: TransparencyLeafKind, commitment: Option<&str>) {
        if let Some(hash) = commitment
            && let Some(idx) = self.log.lookup_commitment(kind, hash)
            && self.seen.insert(idx)
        {
            self.indices.push(idx);
        }
    }

    fn push_ptr(&mut self, kind: TransparencyLeafKind, val: &Value, ptr: &str) {
        self.push(kind, val.pointer(ptr).and_then(Value::as_str));
    }

    fn push_policy_evidence(&mut self, evidence: &Value) {
        let kind = TransparencyLeafKind::PrincipalPolicyHead;
        self.push_ptr(kind, evidence, "/organization/head/stateHash");
        for g in arr(evidence, "groups") {
            self.push_ptr(kind, g, "/head/stateHash");
        }
        for p in arr(evidence, "organizationPayloads") {
            self.push_ptr(kind, p, "/reference/stateHash");
        }
    }

    fn push_batch_projections(&mut self, resp_body: &Value) {
        if let Some(bundles) = resp_body.get("bundles").and_then(Value::as_object) {
            for mh in bundles.keys() {
                self.push(TransparencyLeafKind::AccessManifestHead, Some(mh.as_str()));
            }
        }
        if let Some(by_org) = resp_body
            .get("policyEvidenceByOrganization")
            .and_then(Value::as_object)
        {
            for ev in by_org.values() {
                self.push_policy_evidence(ev);
            }
        }
    }

    fn push_req_rekeys(&mut self, req_body: Option<&Value>) {
        if let Some(req) = req_body {
            for rk in arr(req, "containerRekeys") {
                self.push(
                    TransparencyLeafKind::AccessManifestHead,
                    opt_str(rk, "expectedManifestHash"),
                );
            }
        }
    }

    fn push_dek(&mut self, signed_bundle: &Value) {
        self.push(
            TransparencyLeafKind::DocumentContentKeyBundle,
            compute_dek_bundle_hash(signed_bundle).as_deref(),
        );
    }
}

fn arr<'a>(obj: &'a Value, key: &str) -> &'a [Value] {
    obj.get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Collects deduplicated leaf indices in `log` required to prove a 2xx
/// response on `route`.
pub(crate) fn collect_route_leaf_indices(
    log: &SimTransparencyLog,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Vec<usize> {
    let mut c = LeafCollector::new(log);
    match route {
        TransparencyRouteKind::AuthUserIdentity
        | TransparencyRouteKind::AuthDeviceStateChain
        | TransparencyRouteKind::AuthDeviceStateCommit
        | TransparencyRouteKind::AuthDeviceStateKeys => collect_auth(&mut c, route, resp_body),
        TransparencyRouteKind::PrincipalPolicy
        | TransparencyRouteKind::PrincipalHistory
        | TransparencyRouteKind::PrincipalMemberEnvelopes
        | TransparencyRouteKind::OrgPolicyHistory
        | TransparencyRouteKind::OrgGroupPolicyCommit
        | TransparencyRouteKind::OrgGroupCreate
        | TransparencyRouteKind::OrgGroupDelete => collect_policy(&mut c, route, resp_body),
        TransparencyRouteKind::ContainerWriterProjectionsQuery
        | TransparencyRouteKind::ContainerCreateWithMetadata
        | TransparencyRouteKind::ContainerMutation
        | TransparencyRouteKind::ContainerDelete
        | TransparencyRouteKind::ContainerKekLog => {
            collect_containers(&mut c, route, req_body, resp_body);
        }
        TransparencyRouteKind::DocumentWriterProjectionsQuery
        | TransparencyRouteKind::DocumentCreate
        | TransparencyRouteKind::DocumentLinkSetMutation
        | TransparencyRouteKind::DocumentSync
        | TransparencyRouteKind::DocumentPullsQuery
        | TransparencyRouteKind::DocumentDekLog
        | TransparencyRouteKind::DocumentPurgeGet
        | TransparencyRouteKind::DocumentPurgePost => {
            collect_documents(&mut c, route, req_body, resp_body);
        }
        TransparencyRouteKind::BlobAttachmentBind
        | TransparencyRouteKind::BlobAttachmentDetach
        | TransparencyRouteKind::DocumentAttachmentsList => {
            collect_attachments(&mut c, route, req_body, resp_body);
        }
        TransparencyRouteKind::AuthRegister | TransparencyRouteKind::OrgCreate => {}
    }
    c.indices
}

fn collect_auth(c: &mut LeafCollector<'_>, route: TransparencyRouteKind, resp_body: &Value) {
    match route {
        TransparencyRouteKind::AuthUserIdentity => {
            if let Some(pop) = resp_body.get("rootIdentityPop") {
                c.push(
                    TransparencyLeafKind::RootIdentityPop,
                    compute_root_pop_statement_hash(pop).as_deref(),
                );
            }
        }
        TransparencyRouteKind::AuthDeviceStateChain => {
            for link in arr(resp_body, "links") {
                if let Some(st) = link.get("state") {
                    c.push(
                        TransparencyLeafKind::UserDeviceStateHead,
                        compute_device_state_hash(st).as_deref(),
                    );
                }
            }
            c.push_ptr(
                TransparencyLeafKind::UserDeviceStateHead,
                resp_body,
                "/head/stateHash",
            );
        }
        TransparencyRouteKind::AuthDeviceStateCommit
        | TransparencyRouteKind::AuthDeviceStateKeys => {
            c.push_ptr(
                TransparencyLeafKind::UserDeviceStateHead,
                resp_body,
                "/head/stateHash",
            );
        }
        _ => {}
    }
}

fn collect_policy(c: &mut LeafCollector<'_>, route: TransparencyRouteKind, resp_body: &Value) {
    let pol_kind = TransparencyLeafKind::PrincipalPolicyHead;
    match route {
        TransparencyRouteKind::PrincipalPolicy | TransparencyRouteKind::PrincipalHistory => {
            c.push_ptr(pol_kind, resp_body, "/currentState/stateHash");
            c.push_ptr(pol_kind, resp_body, "/head/stateHash");
            for entry in arr(resp_body, "previousStates") {
                c.push_ptr(pol_kind, entry, "/state/stateHash");
            }
        }
        TransparencyRouteKind::PrincipalMemberEnvelopes => {
            c.push(pol_kind, opt_str(resp_body, "stateHash"));
        }
        TransparencyRouteKind::OrgPolicyHistory => {
            c.push(pol_kind, opt_str(resp_body, "stateHash"));
            if let Some(ev) = resp_body.get("evidence") {
                c.push_policy_evidence(ev);
            }
        }
        TransparencyRouteKind::OrgGroupPolicyCommit
        | TransparencyRouteKind::OrgGroupCreate
        | TransparencyRouteKind::OrgGroupDelete => {
            for field in ["organizationPolicy", "groupPolicy", "memberPolicy"] {
                if let Some(pol) = resp_body.get(field) {
                    c.push_ptr(pol_kind, pol, "/head/stateHash");
                    for m in arr(pol, "containerMutations") {
                        c.push_ptr(
                            TransparencyLeafKind::AccessManifestHead,
                            m,
                            "/manifestHead/manifestHash",
                        );
                    }
                }
            }
            c.push_ptr(pol_kind, resp_body, "/group/currentState/stateHash");
        }
        _ => {}
    }
}

fn collect_containers(
    c: &mut LeafCollector<'_>,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) {
    let mh_kind = TransparencyLeafKind::AccessManifestHead;
    match route {
        TransparencyRouteKind::ContainerWriterProjectionsQuery => {
            c.push_batch_projections(resp_body);
            for item in arr(resp_body, "results") {
                if let Some(sb) = item.pointer("/metadataDocument/contentKeyBundle/signedBundle") {
                    c.push_dek(sb);
                }
                if let Some(ev) = item.pointer("/deletion/event") {
                    c.push(
                        TransparencyLeafKind::PurgeProof,
                        compute_access_event_hash(ev).as_deref(),
                    );
                }
            }
        }
        TransparencyRouteKind::ContainerCreateWithMetadata => {
            c.push_ptr(mh_kind, resp_body, "/container/manifestHead/manifestHash");
            c.push_ptr(mh_kind, resp_body, "/metadataDocument/manifestHash");
            if let Some(sb) =
                req_body.and_then(|r| r.pointer("/metadataDocument/contentKeyBundle/signedBundle"))
            {
                c.push_dek(sb);
            }
        }
        TransparencyRouteKind::ContainerMutation => {
            c.push_ptr(mh_kind, resp_body, "/manifestHead/manifestHash");
            for rk in arr(resp_body, "containerRekeys") {
                c.push_ptr(mh_kind, rk, "/manifestHead/manifestHash");
            }
        }
        TransparencyRouteKind::ContainerDelete => {
            if let Some(ev) = req_body.and_then(|r| r.get("event")) {
                c.push(
                    TransparencyLeafKind::PurgeProof,
                    compute_access_event_hash(ev).as_deref(),
                );
            }
        }
        TransparencyRouteKind::ContainerKekLog => {
            for ep in arr(resp_body, "epochs") {
                c.push(mh_kind, opt_str(ep, "accessManifestHash"));
            }
        }
        _ => {}
    }
}

fn collect_documents(
    c: &mut LeafCollector<'_>,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) {
    let mh_kind = TransparencyLeafKind::AccessManifestHead;
    match route {
        TransparencyRouteKind::DocumentWriterProjectionsQuery => {
            c.push_batch_projections(resp_body);
            for item in arr(resp_body, "results") {
                if let Some(sb) = item.pointer("/projection/contentKeyBundle/signedBundle") {
                    c.push_dek(sb);
                }
            }
        }
        TransparencyRouteKind::DocumentCreate | TransparencyRouteKind::DocumentLinkSetMutation => {
            c.push(mh_kind, opt_str(resp_body, "manifestHash"));
            if let Some(sb) = req_body.and_then(|r| r.pointer("/contentKeyBundle/signedBundle")) {
                c.push_dek(sb);
            }
            c.push_req_rekeys(req_body);
        }
        TransparencyRouteKind::DocumentSync => {
            if let Some(sb) = req_body.and_then(|r| r.pointer("/contentKeyBundle/signedBundle")) {
                c.push_dek(sb);
            }
            for b in arr(resp_body, "contentKeyBundles") {
                if let Some(sb) = b.get("signedBundle") {
                    c.push_dek(sb);
                }
            }
            c.push_req_rekeys(req_body);
        }
        TransparencyRouteKind::DocumentPullsQuery => {
            for item in arr(resp_body, "results") {
                for b in item
                    .pointer("/sync/contentKeyBundles")
                    .and_then(Value::as_array)
                    .map_or(&[][..], Vec::as_slice)
                {
                    if let Some(sb) = b.get("signedBundle") {
                        c.push_dek(sb);
                    }
                }
            }
        }
        TransparencyRouteKind::DocumentDekLog => {
            for ep in arr(resp_body, "epochs") {
                if let Some(sb) = ep.get("signedBundle") {
                    c.push_dek(sb);
                    c.push(mh_kind, opt_str(sb, "linkSetManifestHash"));
                }
            }
        }
        TransparencyRouteKind::DocumentPurgeGet | TransparencyRouteKind::DocumentPurgePost => {
            collect_purge_indices(c, resp_body);
        }
        _ => {}
    }
}

fn collect_attachments(
    c: &mut LeafCollector<'_>,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) {
    let att_kind = TransparencyLeafKind::AttachmentBindingEvent;
    match route {
        TransparencyRouteKind::BlobAttachmentBind => {
            c.push(att_kind, opt_str(resp_body, "eventHash"));
            if let Some(sb) =
                req_body.and_then(|r| r.pointer("/documentSync/contentKeyBundle/signedBundle"))
            {
                c.push_dek(sb);
            }
            c.push_req_rekeys(req_body);
        }
        TransparencyRouteKind::BlobAttachmentDetach => {
            if let Some(ev) = req_body.and_then(|r| r.get("event")) {
                c.push(att_kind, compute_access_event_hash(ev).as_deref());
            }
            c.push_req_rekeys(req_body);
        }
        TransparencyRouteKind::DocumentAttachmentsList => {
            for item in arr(resp_body, "attachments") {
                c.push_ptr(att_kind, item, "/bindingEvent/eventHash");
            }
        }
        _ => {}
    }
}

fn collect_purge_indices(c: &mut LeafCollector<'_>, resp_body: &Value) {
    let mh_kind = TransparencyLeafKind::AccessManifestHead;
    c.push_ptr(
        TransparencyLeafKind::PurgeProof,
        resp_body,
        "/purgeEvent/eventHash",
    );
    c.push_ptr(mh_kind, resp_body, "/documentManifest/manifestHash");
    for key in [
        "authorizingContainerPath",
        "documentManifestPredecessors",
        "documentContainerManifestHistory",
    ] {
        for b in arr(resp_body, key) {
            c.push(mh_kind, opt_str(b, "manifestHash"));
        }
    }
    for path in arr(resp_body, "documentManifestContainerPaths") {
        for b in path.as_array().map_or(&[][..], Vec::as_slice) {
            c.push(mh_kind, opt_str(b, "manifestHash"));
        }
    }
    if let Some(ev) = resp_body.get("policyEvidence") {
        c.push_policy_evidence(ev);
    }
}

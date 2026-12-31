//! Shared projection org-ID, signer-triplet, and group-reference JSON boundary
//! parsers for [`super::super::executor_org_trust`],
//! [`super::super::executor_peer_collect`], and
//! [`super::super::executor_principal_signers`].

use serde_json::Value;

use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::documents::document_sync_types::DocumentSyncUpdateWire;
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::runner::parse::HistoricalContentKeyBundlesRef;
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::parse::served_org_parse::ServedProjectionRef;
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;

/// Borrowed view over a single served manifest bundle JSON object (for example a
/// path entry or history entry inside a container/document projection).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct ServedManifestBundleRef<'a>(&'a Value);

impl<'a> ServedManifestBundleRef<'a> {
    /// Wraps a served manifest bundle JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }
}

/// Non-empty `(user_id, device_id, key_fingerprint)` triplet extracted from a
/// wire manifest event, write header, signed bundle, or policy state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct SignerTripletRef<'a> {
    pub(in crate::sync) user_id: &'a str,
    pub(in crate::sync) device_id: &'a str,
    pub(in crate::sync) key_fingerprint: &'a str,
}

pub(super) fn non_empty_str(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// Extracts `organizationId` strictly from container path/fields (never `documentManifest`).
#[inline(never)]
#[must_use]
pub(crate) fn container_projection_org_id(projection: ServedProjectionRef<'_>) -> Option<&str> {
    let raw = projection.as_value();
    raw.get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|entry| entry.pointer("/state/organizationId"))
        .and_then(non_empty_str)
        .or_else(|| raw.get("organizationId").and_then(non_empty_str))
        .or_else(|| raw.pointer("/event/organizationId").and_then(non_empty_str))
}

/// Extracts `organizationId` from a served container, document, or deletion projection.
#[inline(never)]
#[must_use]
pub(crate) fn projection_org_id(projection: ServedProjectionRef<'_>) -> Option<&str> {
    projection
        .as_value()
        .pointer("/documentManifest/state/organizationId")
        .and_then(non_empty_str)
        .or_else(|| container_projection_org_id(projection))
}

enum BundleVisitor<'a, 'b> {
    Signers(&'b mut dyn FnMut(SignerTripletRef<'a>)),
    Groups(&'b mut Vec<ReferencedGroupTarget>),
}

impl<'a> BundleVisitor<'a, '_> {
    fn visit_bundle(&mut self, bundle: &'a Value) {
        match self {
            Self::Signers(f) => {
                if let Some(ev) = bundle.get("event").and_then(|e| e.get("event"))
                    && let Some(triplet) = parse_signer_triplet(
                        ev,
                        "signerUserId",
                        "signerDeviceId",
                        "signerKeyFingerprint",
                    )
                {
                    f(triplet);
                }
            }
            Self::Groups(out) => collect_bundle_group_refs_raw(bundle, out),
        }
    }

    fn visit_projection_extras(&mut self, projection: &'a Value) {
        let Self::Signers(f) = self else {
            return;
        };
        if let Some(ev) = projection
            .get("deletion")
            .and_then(|d| d.get("event"))
            .and_then(|e| e.get("event"))
            && let Some(triplet) =
                parse_signer_triplet(ev, "signerUserId", "signerDeviceId", "signerKeyFingerprint")
        {
            f(triplet);
        }
        if let Some(sb) = projection
            .get("contentKeyBundle")
            .and_then(|b| b.get("signedBundle"))
            && let Some(triplet) =
                parse_signer_triplet(sb, "signerUserId", "signerDeviceId", "signerKeyFingerprint")
        {
            f(triplet);
        }
    }
}

/// Walks every manifest bundle cited inside a served `ContainerWriterProjection`
/// or `DocumentWriterProjection` (including recursive `authorizingContainerPaths`).
#[inline(never)]
fn visit_projection_bundles<'a>(projection: &'a Value, visitor: &mut BundleVisitor<'a, '_>) {
    for field in [
        "path",
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        for bundle in projection
            .get(field)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            visitor.visit_bundle(bundle);
        }
    }
    for level in projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for bundle in level
            .get("containerManifestHistory")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            visitor.visit_bundle(bundle);
        }
    }
    for p in projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for bundle in p
            .get("path")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            visitor.visit_bundle(bundle);
        }
    }
    for p in projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for bundle in p.as_array().into_iter().flatten() {
            visitor.visit_bundle(bundle);
        }
    }
    if let Some(m) = projection.get("documentManifest") {
        visitor.visit_bundle(m);
    }
    visitor.visit_projection_extras(projection);
    for p in projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_projection_bundles(p, visitor);
    }
}

fn parse_signer_triplet<'a>(
    obj: &'a Value,
    user_field: &str,
    device_field: &str,
    fp_field: &str,
) -> Option<SignerTripletRef<'a>> {
    Some(SignerTripletRef {
        user_id: obj.get(user_field).and_then(non_empty_str)?,
        device_id: obj.get(device_field).and_then(non_empty_str)?,
        key_fingerprint: obj.get(fp_field).and_then(non_empty_str)?,
    })
}

/// Visits every signer identity triplet cited inside a served projection.
pub(in crate::sync) fn for_each_projection_signer<'a>(
    projection: ServedProjectionRef<'a>,
    visit: &mut dyn FnMut(SignerTripletRef<'a>),
) {
    let mut visitor = BundleVisitor::Signers(visit);
    visit_projection_bundles(projection.as_value(), &mut visitor);
}

/// Visits every signer identity triplet cited across `previousStates` and
/// `currentState` of a wire principal policy bundle.
pub(in crate::sync) fn for_each_policy_bundle_signer<'a>(
    bundle: PolicyBundleWire<'a>,
    mut visit: impl FnMut(SignerTripletRef<'a>),
) {
    let raw = bundle.as_value();
    let mut emit = |state: &'a Value| {
        if let Some(triplet) = parse_signer_triplet(
            state,
            "signerUserId",
            "signerDeviceId",
            "signerUserKeyFingerprint",
        ) {
            visit(triplet);
        }
    };
    if let Some(prev) = raw.get("previousStates").and_then(Value::as_array) {
        for entry in prev {
            if let Some(st) = entry.get("state") {
                emit(st);
            }
        }
    }
    if let Some(cur) = raw.get("currentState") {
        emit(cur);
    }
}

/// Visits every writer/signer triplet on pulled updates and historical content-key bundles.
pub(in crate::sync) fn for_each_update_and_bundle_signer<'a>(
    updates: &'a [DocumentSyncUpdateWire],
    bundles: HistoricalContentKeyBundlesRef<'a>,
    mut visit: impl FnMut(SignerTripletRef<'a>),
) {
    for update in updates {
        if let Some(triplet) = parse_signer_triplet(
            &update.write_header,
            "writerUserId",
            "writerDeviceId",
            "writerKeyFingerprint",
        ) {
            visit(triplet);
        }
    }
    for bundle in bundles.as_slice() {
        if let Some(sb) = bundle.get("signedBundle")
            && let Some(triplet) =
                parse_signer_triplet(sb, "signerUserId", "signerDeviceId", "signerKeyFingerprint")
        {
            visit(triplet);
        }
    }
}

/// Visits both event and write-header signer triplets on one attachment binding summary.
pub(in crate::sync) fn for_each_attachment_binding_signer<'a>(
    binding: &'a BlobAttachmentSummaryWire,
    mut visit: impl FnMut(SignerTripletRef<'a>),
) {
    if let Some(ev) = binding.binding_event.get("event")
        && let Some(triplet) =
            parse_signer_triplet(ev, "signerUserId", "signerDeviceId", "signerKeyFingerprint")
    {
        visit(triplet);
    }
    if let Some(triplet) = parse_signer_triplet(
        &binding.write_header,
        "writerUserId",
        "writerDeviceId",
        "writerKeyFingerprint",
    ) {
        visit(triplet);
    }
}

fn push_group_target(org_id: &str, h: &Value, out: &mut Vec<ReferencedGroupTarget>) {
    if h.get("principalType").and_then(Value::as_str) != Some("group") {
        return;
    }
    let (Some(pid), Some(ver), Some(ep), Some(fp), Some(sh)) = (
        h.get("principalId").and_then(Value::as_str),
        h.get("version").and_then(Value::as_u64),
        h.get("keyEpoch").and_then(Value::as_u64),
        h.get("keyFingerprint").and_then(Value::as_str),
        h.get("stateHash").and_then(Value::as_str),
    ) else {
        return;
    };
    out.push(ReferencedGroupTarget {
        organization_id: org_id.to_owned(),
        head: ExpectedPrincipalHead {
            principal_type: "group".to_owned(),
            principal_id: pid.to_owned(),
            version: ver,
            key_epoch: ep,
            key_fingerprint: fp.to_owned(),
            state_hash: sh.to_owned(),
        },
    });
}

fn collect_bundle_group_refs_raw(bundle: &Value, out: &mut Vec<ReferencedGroupTarget>) {
    // Only use organizationId carried inside the signed bundle itself (never
    // fall back to an unsigned outer projection wrapper field).
    let org_id = bundle
        .get("state")
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .or_else(|| {
            bundle
                .get("manifest")
                .and_then(|m| m.get("organizationId"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            bundle
                .get("event")
                .and_then(|e| e.get("event"))
                .and_then(|e| e.get("organizationId"))
                .and_then(Value::as_str)
        });
    let Some(org_id) = org_id else {
        return;
    };
    let sources = [
        bundle
            .get("state")
            .and_then(|s| s.get("referencedPrincipalHeads")),
        bundle
            .get("event")
            .and_then(|e| e.get("body"))
            .and_then(|b| b.get("referencedPrincipalHeads")),
    ];
    for arr in sources.into_iter().flatten().filter_map(Value::as_array) {
        for h in arr {
            push_group_target(org_id, h, out);
        }
    }
    if let Some(single) = bundle
        .get("event")
        .and_then(|e| e.get("body"))
        .and_then(|b| b.get("referencedPrincipalHead"))
    {
        push_group_target(org_id, single, out);
    }
}

/// Collects every referenced `group` principal head cited anywhere inside a
/// served `ContainerWriterProjection` or `DocumentWriterProjection`.
#[inline(never)]
pub(crate) fn collect_projection_group_refs(
    projection: ServedProjectionRef<'_>,
    out: &mut Vec<ReferencedGroupTarget>,
) {
    let mut visitor = BundleVisitor::Groups(out);
    visit_projection_bundles(projection.as_value(), &mut visitor);
}

/// Collects every referenced `group` principal head cited inside one served manifest bundle.
pub(in crate::sync) fn collect_bundle_group_refs(
    bundle: ServedManifestBundleRef<'_>,
    out: &mut Vec<ReferencedGroupTarget>,
) {
    collect_bundle_group_refs_raw(bundle.0, out);
}

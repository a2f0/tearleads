//! Document purges: `documentPurge.ts` of `@tearleads/crypto`. A document
//! that is in one container is purged by an event an admin of that container
//! signs, which names the whole path that makes the signer one.

use super::evidence::{LinkSetEvidence, list, property};
use crate::keying::container::grants::{
    ContainerPath, EventEvidence, container_access_level_rank, container_access_level_value_rank,
    container_path_access, require_container_path_last,
};
use crate::keying::document::js::{is_str, is_string, strictly_equal};
use crate::keying::enums::{AccessEventType, AccessObjectKind, ContainerAccessLevel};
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::{assert_exact_keys, read_hash_array, read_hash_string, read_string};
use crate::keying::{Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse};

const BODY: &str = "document.purge event body";

/// The body of a `document.purge` event.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentPurgeAccessEventBody<'t> {
    /// The manifests of the path that authorizes the signer, root first.
    pub authorizing_container_manifest_hashes: Vec<&'t str>,
    /// The one container the document is in.
    pub container_id: JsString<'t>,
    /// That container's manifest: the path's last.
    pub container_manifest_hash: &'t str,
    /// The document's link-set manifest the event purges.
    pub document_manifest_hash: &'t str,
}

impl<'t> DocumentPurgeAccessEventBody<'t> {
    /// `normalizeDocumentPurgeAccessEventBody`: the body `value` holds.
    ///
    /// # Errors
    ///
    /// The first refusal the TypeScript gives, in its order: the object's
    /// keys, its path, its event type, then each other field.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "authorizingContainerManifestHashes",
                "containerId",
                "containerManifestHash",
                "documentManifestHash",
                "eventType",
            ],
            BODY,
        )?;
        let hashes = read_hash_array(
            record.get("authorizingContainerManifestHashes"),
            "document.purge event body.authorizingContainerManifestHashes",
        )?;
        if hashes.is_empty() {
            return missing("document purge authorization path hashes are required");
        }
        let mut distinct = hashes.clone();
        crate::canonical::sort_stable(&mut distinct);
        distinct.dedup();
        if distinct.len() != hashes.len() {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "document purge authorization path hashes contain a duplicate",
            );
        }
        if !is_str(
            record.get("eventType"),
            AccessEventType::DocumentPurge.as_str(),
        ) {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "document purge event body must use document.purge",
            );
        }
        Ok(Self {
            authorizing_container_manifest_hashes: hashes,
            container_id: read_string(record, "containerId", BODY)?,
            container_manifest_hash: read_hash_string(record, "containerManifestHash", BODY)?,
            document_manifest_hash: read_hash_string(record, "documentManifestHash", BODY)?,
        })
    }

    /// The body as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            (
                "authorizingContainerManifestHashes",
                self.authorizing_container_manifest_hashes.clone().into(),
            ),
            ("containerId", self.container_id.into()),
            ("containerManifestHash", self.container_manifest_hash.into()),
            ("documentManifestHash", self.document_manifest_hash.into()),
            ("eventType", AccessEventType::DocumentPurge.as_str().into()),
        ])
    }
}

fn missing<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::ObjectMismatch, message)
}

/// `assertPurgeEventIdentity`: the event purges the document its verifier
/// holds, at the link set it holds.
fn assert_identity(
    body: &DocumentPurgeAccessEventBody<'_>,
    event: &EventEvidence<'_>,
    document: &LinkSetEvidence<'_>,
    expected_document_id: JsValue<'_>,
) -> KeyingResult<()> {
    if !is_str(event.event_type, AccessEventType::DocumentPurge.as_str())
        || !is_str(event.object_kind, AccessObjectKind::Document.as_str())
    {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "document purge event must target a document",
        );
    }
    if !expected_document_id.is_undefined()
        && !strictly_equal(event.object_id, expected_document_id)
    {
        return mismatch("document purge event targets the wrong document");
    }
    if !strictly_equal(event.object_id, document.document_id)
        || !strictly_equal(event.organization_id, document.organization_id)
    {
        return mismatch("document purge event does not match the document manifest");
    }
    if !strictly_equal(event.previous_manifest_hash, document.manifest_hash)
        || !is_str(document.manifest_hash, body.document_manifest_hash)
    {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "document purge event does not bind the supplied document head",
        );
    }
    Ok(())
}

/// `assertPurgeDependencies`: the document is in the one container the body
/// names, and the event cites exactly the path the body names.
fn assert_dependencies(
    body: &DocumentPurgeAccessEventBody<'_>,
    event: &EventEvidence<'_>,
    document: &LinkSetEvidence<'_>,
) -> KeyingResult<()> {
    let mut linked = document.linked()?.iter();
    let only = linked.next().filter(|_| linked.next().is_none());
    if !only.is_some_and(|only| is_string(only, body.container_id)) {
        return missing("document purge requires exactly one linked container");
    }
    let hashes = &body.authorizing_container_manifest_hashes;
    if hashes.last() != Some(&body.container_manifest_hash) {
        return missing("document purge authorization path does not end at its container head");
    }
    let mut expected = hashes.clone();
    crate::canonical::sort_stable(&mut expected);
    let cited = list(event.dependency_manifest_hashes)?;
    if cited.len() != expected.len()
        || cited
            .iter()
            .zip(&expected)
            .any(|(cited, expected)| !is_str(cited, expected))
    {
        return missing("document purge event must bind exactly its authorizing container path");
    }
    Ok(())
}

/// `requirePurgeAuthorization`: the path the verifier holds is the one the
/// body names, from a root down to the document's container, and makes the
/// signer an admin of it.
fn require_authorization<'t>(
    body: &DocumentPurgeAccessEventBody<'_>,
    event: &EventEvidence<'t>,
    document: &LinkSetEvidence<'_>,
    path: &ContainerPath<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<()> {
    let path = path.entries();
    let container = require_container_path_last(path, "document.purge authorization")?;
    let rooted = path.first().is_some_and(|root| {
        root.parent_container_id.is_null() && root.parent_manifest_hash.is_null()
    });
    if !rooted {
        return missing("document purge authorization path must start at a root container");
    }
    let hashes = &body.authorizing_container_manifest_hashes;
    let unsigned = "document purge authorization path does not match the signed path";
    let mut parent = None;
    for (index, manifest) in path.iter().enumerate() {
        if !hashes
            .get(index)
            .is_some_and(|hash| is_str(manifest.manifest_hash, hash))
        {
            return missing(unsigned);
        }
        if !strictly_equal(manifest.organization_id, document.organization_id) {
            return mismatch("document purge authorization path crosses organizations");
        }
        if parent.is_some_and(|parent| !strictly_equal(manifest.parent_container_id, parent)) {
            return missing("document purge authorization path is not contiguous");
        }
        parent = Some(manifest.container_id);
    }
    if hashes.len() != path.len() {
        return missing(unsigned);
    }
    if !is_string(container.container_id, body.container_id)
        || !is_str(container.manifest_hash, body.container_manifest_hash)
    {
        return missing(
            "document.purge authorization path does not end at the signed container manifest",
        );
    }
    if !strictly_equal(container.organization_id, document.organization_id) {
        return mismatch(
            "document.purge authorization container belongs to the wrong organization",
        );
    }
    let access = container_path_access(
        path,
        event.signer_user_id,
        Some("historical container authorization"),
        None,
        principal_policies,
    )?;
    let admin = container_access_level_rank(ContainerAccessLevel::Admin);
    if access
        .level
        .is_none_or(|level| container_access_level_value_rank(level) < admin)
    {
        return refuse(
            KeyingVerificationCode::Unauthorized,
            "document.purge authorization signer lacks admin access",
        );
    }
    Ok(())
}

/// `verifyDocumentPurgeEvent`: holds a verified `document.purge` event to
/// the document's link set and to the path that makes its signer an admin
/// of the document's one container.
///
/// `evidence` is `{ event, documentManifest, authorizingContainerPath,
/// expectedDocumentId }`: the verified event as [`EventEvidence::read`]
/// reads it, the verified link set as [`LinkSetEvidence::read`] reads it,
/// the path as [`ContainerPath::read`] reads it, with its group grants read
/// as of the states it cites, and the document the caller expects.
///
/// # Errors
///
/// The first refusal the TypeScript gives, in its order: the body's, the
/// event's identity, what it cites, then the path's and the signer's.
pub fn verify_document_purge_event<'t>(
    body: JsValue<'t>,
    evidence: JsValue<'t>,
) -> KeyingResult<()> {
    let body = DocumentPurgeAccessEventBody::normalize(body)?;
    let of = |key| property(evidence, key);
    let event = EventEvidence::read(of("event")?)?;
    let document = LinkSetEvidence::read(of("documentManifest")?)?;
    assert_identity(&body, &event, &document, of("expectedDocumentId")?)?;
    assert_dependencies(&body, &event, &document)?;
    let path = ContainerPath::read(of("authorizingContainerPath")?)?;
    let principal_policies = PrincipalPolicyDirectory::read(of("principalPolicies")?)?;
    require_authorization(&body, &event, &document, &path, principal_policies.as_ref())
}

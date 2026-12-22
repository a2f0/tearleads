//! What the terminal events `document.purge` and `container.delete` share.
//! Each names a container path, root first, that makes its signer an admin.

use super::js::{Operand, is_text};
use super::path::{
    ContainerPath, ContainerPathEntry, container_access_level_value_rank, container_path_access,
    require_container_path_last,
};
use super::{EventEvidence, container_access_level_rank};
use crate::keying::enums::{AccessEventType, ContainerAccessLevel};
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::read_hash_array;
use crate::keying::{
    JsRecord, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

/// The name of the path in the body of a terminal event.
pub(in crate::keying) const AUTHORIZING_PATH: &str = "authorizingContainerManifestHashes";

/// One kind of terminal event.
#[derive(Debug, Clone, Copy)]
pub(in crate::keying) struct TerminalEvent {
    event_type: AccessEventType,
    /// What its refusals call it.
    name: &'static str,
}

impl TerminalEvent {
    pub(in crate::keying) const DOCUMENT_PURGE: Self = Self {
        event_type: AccessEventType::DocumentPurge,
        name: "document purge",
    };
    pub(super) const CONTAINER_DELETE: Self = Self {
        event_type: AccessEventType::ContainerDelete,
        name: "container delete",
    };

    fn missing<T>(self, rest: &str) -> KeyingResult<T> {
        let message = format!("{} {rest}", self.name);
        refuse(KeyingVerificationCode::MissingDependency, message)
    }

    /// The path that `record`, an event's body, names, and that the body is of
    /// this type.
    pub(in crate::keying) fn read_path(self, record: JsRecord<'_>) -> KeyingResult<Vec<&str>> {
        let event_type = self.event_type.as_str();
        let label = format!("{event_type} event body.{AUTHORIZING_PATH}");
        let hashes = read_hash_array(record.get(AUTHORIZING_PATH), &label)?;
        if hashes.is_empty() {
            return self.missing("authorization path hashes are required");
        }
        if !sorted(&hashes).is_sorted_by(|a, b| a != b) {
            let message = format!(
                "{} authorization path hashes contain a duplicate",
                self.name
            );
            return refuse(KeyingVerificationCode::DuplicateEntry, message);
        }
        if !is_text(record.get("eventType"), event_type) {
            let message = format!("{} event body must use {event_type}", self.name);
            return refuse(KeyingVerificationCode::InvalidDomain, message);
        }
        Ok(hashes)
    }

    /// The event depends on exactly the path `hashes` that its body names.
    pub(in crate::keying) fn assert_binds(
        self,
        event: &EventEvidence<'_>,
        hashes: &[&str],
    ) -> KeyingResult<()> {
        let Some(cited) = event.dependency_manifest_hashes.as_array() else {
            return refuse_error("terminal event evidence holds a list that is none");
        };
        let expected = sorted(hashes);
        if cited.len() != expected.len()
            || cited
                .iter()
                .zip(&expected)
                .any(|(cited, hash)| !is_text(cited, hash))
        {
            return self.missing("event must bind exactly its authorizing container path");
        }
        Ok(())
    }

    /// The last container of `path`, which is the signed path `hashes`: it
    /// starts at a root, stays in `organization_id`, and each container is the
    /// child of the one before it.
    pub(in crate::keying) fn require_path<'p, 't>(
        self,
        path: &'p ContainerPath<'t>,
        hashes: &[&str],
        organization_id: JsValue<'_>,
    ) -> KeyingResult<&'p ContainerPathEntry<'t>> {
        let path = path.entries();
        let label = format!("{} authorization", self.event_type.as_str());
        let last = require_container_path_last(path, &label)?;
        if !path.first().is_some_and(|root| {
            root.parent_container_id.is_null() && root.parent_manifest_hash.is_null()
        }) {
            return self.missing("authorization path must start at a root container");
        }
        let unsigned = "authorization path does not match the signed path";
        let mut parent = None;
        for (index, manifest) in path.iter().enumerate() {
            if !hashes
                .get(index)
                .is_some_and(|hash| is_text(manifest.manifest_hash, hash))
            {
                return self.missing(unsigned);
            }
            if !Operand::from(manifest.organization_id).is(organization_id) {
                let message = format!("{} authorization path crosses organizations", self.name);
                return refuse(KeyingVerificationCode::ObjectMismatch, message);
            }
            if parent.is_some_and(|parent| !Operand::from(manifest.parent_container_id).is(parent))
            {
                return self.missing("authorization path is not contiguous");
            }
            parent = Some(manifest.container_id);
        }
        if hashes.len() != path.len() {
            return self.missing(unsigned);
        }
        Ok(last)
    }

    /// `path` makes the signer of `event` an admin of its last container.
    pub(in crate::keying) fn require_admin<'t>(
        self,
        event: &EventEvidence<'t>,
        path: &ContainerPath<'t>,
        principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
    ) -> KeyingResult<()> {
        let access = container_path_access(
            path.entries(),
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
            let event_type = self.event_type.as_str();
            let message = format!("{event_type} authorization signer lacks admin access");
            return refuse(KeyingVerificationCode::Unauthorized, message);
        }
        Ok(())
    }
}

fn sorted<'t>(hashes: &[&'t str]) -> Vec<&'t str> {
    let mut sorted = hashes.to_vec();
    crate::canonical::sort_stable(&mut sorted);
    sorted
}

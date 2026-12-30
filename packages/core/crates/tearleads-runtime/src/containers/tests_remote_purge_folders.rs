//! The folders that the server of the purge tests has signed.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;

use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, LiveActor};
use crate::test_host::NativeCallbackHost;

/// The folders from the root down to one of them, which is the last.
type SignedPath = Vec<Rc<ContainerFixture>>;

pub(crate) struct SignedFolders {
    org_id: String,
    actor: LiveActor,
    paths: RefCell<Vec<(String, SignedPath)>>,
}

impl SignedFolders {
    pub(crate) fn new(org_id: &str, actor: &LiveActor, paths: Vec<(&str, SignedPath)>) -> Self {
        let paths = paths.into_iter().map(|(id, path)| (id.to_owned(), path));
        Self {
            org_id: org_id.to_owned(),
            actor: actor.clone(),
            paths: RefCell::new(paths.collect()),
        }
    }

    /// The signed path of `id`. A folder that only a test knows is signed in the one
    /// that this device shows it in.
    pub(crate) fn path_to(&self, host: &NativeCallbackHost, id: &str) -> SignedPath {
        let known = self.paths.borrow().iter().find(|(it, _)| it == id).cloned();
        if let Some((_, path)) = known {
            return path;
        }
        let row = get_container(&mut HostStoragePort::new(host), id).unwrap();
        let parent = row.unwrap().parent_id.unwrap();
        let mut path = self.path_to(host, &parent);
        let folder = build_container_fixture_impl(
            &mut HostRng::new(host),
            &self.org_id,
            id,
            Some((&parent, path.last().unwrap())),
            None,
            &self.actor,
            None,
        );
        path.push(Rc::new(folder));
        let mut paths = self.paths.borrow_mut();
        paths.push((id.to_owned(), path.clone()));
        path
    }

    /// The server's answer for the folders `ids`. One of them can have another answer
    /// `instead` of what is signed.
    pub(crate) fn answer(
        &self,
        host: &NativeCallbackHost,
        ids: &[String],
        instead: Option<(&str, &Value)>,
    ) -> Value {
        let mut all = json!({
            "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {}, "results": [],
        });
        for id in ids {
            let one = match instead {
                Some((other, answer)) if other == id => answer.clone(),
                _ => {
                    let path = self.path_to(host, id);
                    let path: Vec<&ContainerFixture> = path.iter().map(Rc::as_ref).collect();
                    projection_batch(&self.org_id, &path)
                }
            };
            for field in ["bundles", "policyEvidenceByOrganization"] {
                let more = one[field].as_object().unwrap().clone();
                all[field].as_object_mut().unwrap().extend(more);
            }
            let results = one["results"].as_array().unwrap().clone();
            all["results"].as_array_mut().unwrap().extend(results);
        }
        all
    }

    /// Checks that `request` is signed for the deletion of `id` where that folder is.
    pub(crate) fn expect_deletion(&self, host: &NativeCallbackHost, id: &str, request: &Value) {
        let path = self.path_to(host, id).last().unwrap().path_hashes();
        let body = &request["body"];
        assert_eq!(body["eventType"], "container.delete");
        assert_eq!(body["authorizingContainerManifestHashes"], json!(path));
        assert_eq!(request["event"]["objectId"], id);
    }
}

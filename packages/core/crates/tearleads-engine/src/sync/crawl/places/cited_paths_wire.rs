//! Wire-boundary projection manifest indexers for `cited_paths`, traversing
//! verified path roots (`authorizingContainerPaths`, `linkedContainerPublicPaths`,
//! `documentManifestContainerPaths`) along committed predecessor/parent edges.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::projection_signers::collect_document_cited_folder_hashes;
use crate::sync::mutations::projection_verify::parse::doc_parse::BorrowedVerifiedDocMap;

/// Indexes verified document manifests and the transitive closure of container
/// bundles reachable from verified path roots (`authorizingContainerPaths[*].path`
/// and `documentManifestContainerPaths[*]`) along committed
/// `previousManifestHash` and `parentManifestHash` edges. Stray unverified
/// bundles in history arrays stay excluded.
pub(in crate::sync) fn index_verified_projection_manifests(
    doc_projection: VerifiedDocumentHeadRef<'_>,
) -> (StringMap<&Value>, StringMap<&Value>) {
    index_projection_manifests(doc_projection, false)
}

/// [`index_verified_projection_manifests`] with the paths of folders that this
/// member cannot open, and with the states that each folder event cites. The
/// verification of a projection covers both.
pub(in crate::sync) fn index_all_verified_projection_manifests(
    doc_projection: VerifiedDocumentHeadRef<'_>,
) -> (StringMap<&Value>, StringMap<&Value>) {
    index_projection_manifests(doc_projection, true)
}

#[inline(never)]
fn index_projection_manifests<'a>(
    head: VerifiedDocumentHeadRef<'a>,
    everything: bool,
) -> (StringMap<&'a Value>, StringMap<&'a Value>) {
    let doc_projection = head.as_projection();
    let mut docs = StringMap::new();
    insert_bundle_by_hash(doc_projection.get("documentManifest"), &mut docs);
    insert_bundle_array(doc_projection.get("documentManifestHistory"), &mut docs);

    let mut pool: StringMap<&'a Value> = StringMap::new();
    let mut roots: Vec<String> = Vec::new();
    let entries = |field: &str| {
        let entries = doc_projection.get(field).and_then(Value::as_array);
        entries.into_iter().flatten()
    };
    let public_paths = everything.then(|| entries("linkedContainerPublicPaths"));
    let paths = entries("authorizingContainerPaths")
        .chain(public_paths.into_iter().flatten())
        .filter_map(|entry| entry.get("path"))
        .chain(entries("documentManifestContainerPaths"));
    for path in paths {
        for_each_bundle_with_hash(Some(path), |mh, b| {
            let _ = pool.insert(mh.to_owned(), b);
            roots.push(mh.to_owned());
        });
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            if let Some(keks) = p.get("containerKeks").and_then(Value::as_array) {
                for lvl in keks {
                    for_each_bundle_with_hash(lvl.get("containerManifestHistory"), |mh, b| {
                        if !pool.contains_key(mh) {
                            let _ = pool.insert(mh.to_owned(), b);
                        }
                    });
                }
            }
        }
    }
    for_each_bundle_with_hash(
        doc_projection.get("documentContainerManifestHistory"),
        |mh, b| {
            if !pool.contains_key(mh) {
                let _ = pool.insert(mh.to_owned(), b);
            }
        },
    );
    if everything {
        let docs_ref = BorrowedVerifiedDocMap::from_verified(&docs);
        roots.extend(
            collect_document_cited_folder_hashes(head, docs_ref)
                .into_iter()
                .map(str::to_owned),
        );
    }

    let mut ctrs: StringMap<&'a Value> = StringMap::new();
    let mut stack = roots;
    while let Some(mh) = stack.pop() {
        if ctrs.contains_key(&mh) {
            continue;
        }
        let Some(&bundle) = pool.get(&mh) else {
            continue;
        };
        let _ = ctrs.insert(mh, bundle);
        let cited = bundle.pointer("/event/event/dependencyManifestHashes");
        let cited = cited.filter(|_| everything).and_then(Value::as_array);
        let cited = cited.into_iter().flatten().filter_map(Value::as_str);
        for dep in container_bundle_commitment_edges(bundle).chain(cited) {
            if !ctrs.contains_key(dep) {
                stack.push(dep.to_owned());
            }
        }
    }
    (docs, ctrs)
}

fn container_bundle_commitment_edges(bundle: &Value) -> impl Iterator<Item = &str> {
    [
        bundle.pointer("/event/event/previousManifestHash"),
        bundle.pointer("/state/previousManifestHash"),
        bundle.pointer("/event/body/parentManifestHash"),
        bundle.pointer("/state/parentManifestHash"),
    ]
    .into_iter()
    .filter_map(|v| v.and_then(Value::as_str).filter(|s| !s.is_empty()))
}

fn insert_bundle_by_hash<'a>(bundle: Option<&'a Value>, map: &mut StringMap<&'a Value>) {
    if let Some(b) = bundle
        && let Some(mh) = b.get("manifestHash").and_then(Value::as_str)
    {
        let _ = map.insert(mh.to_owned(), b);
    }
}

fn insert_bundle_array<'a>(arr: Option<&'a Value>, map: &mut StringMap<&'a Value>) {
    for_each_bundle_with_hash(arr, |mh, b| {
        let _ = map.insert(mh.to_owned(), b);
    });
}

fn for_each_bundle_with_hash<'a>(arr: Option<&'a Value>, mut f: impl FnMut(&str, &'a Value)) {
    if let Some(items) = arr.and_then(Value::as_array) {
        for b in items {
            if let Some(mh) = b
                .get("manifestHash")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                f(mh, b);
            }
        }
    }
}

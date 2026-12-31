//! What the repair for hidden folders costs a device with many folders.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json, first_http};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::recovery::tests_root_membership::{T0, seed_synced_ctr};
use crate::sync::recovery::tests_root_membership_sweep::ids_row;
use crate::test_host::NativeCallbackHost;

const FOLDERS: usize = 499;

fn folder(index: usize) -> String {
    format!("f-{index:03}")
}

fn exec(host: &NativeCallbackHost, sql: &str) {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let _ = HostStoragePort::new(host).exec(&query).unwrap();
}

fn row(id: &str, parent_id: Option<&str>) -> Value {
    json!({
        "id": id, "organizationId": "org-1", "parentId": parent_id,
        "systemSlot": Value::Null, "metadataDocumentId": format!("meta-{id}"),
        "effectiveAccessLevel": "write", "hasChildContainers": id == "org-root",
        "createdAt": T0, "updatedAt": T0,
    })
}

/// The server's page for `lane`: what comes after its position, up to its limit.
fn page(lane: &Value) -> Value {
    let id = lane["laneId"].as_str().unwrap();
    if lane["idsOnly"].as_bool().unwrap_or(false) {
        let items = [ids_row("org-root", None, "write")];
        return json!({
            "laneId": id,
            "idsPage": { "items": items, "hasMore": false, "nextWatermark": Value::Null },
        });
    }
    let all: Vec<Value> = match lane["parentId"].as_str() {
        None => vec![row("org-root", None)],
        Some("org-root") => (0..FOLDERS)
            .map(|index| row(&folder(index), Some("org-root")))
            .collect(),
        Some(_) => Vec::new(),
    };
    let after = lane["watermark"]["id"].as_str().unwrap_or("").to_owned();
    let rest: Vec<Value> = all
        .into_iter()
        .filter(|item| item["id"].as_str().unwrap() > after.as_str())
        .collect();
    let limit = usize::try_from(lane["limit"].as_u64().unwrap_or(500)).unwrap();
    let items = &rest[..limit.min(rest.len())];
    let position = items.last().map_or(
        Value::Null,
        |last| json!({ "id": last["id"], "updatedAt": T0 }),
    );
    json!({
        "laneId": id,
        "page": {
            "items": items, "tombstones": [], "hasMore": rest.len() > items.len(),
            "nextWatermark": position,
        },
    })
}

/// A device that has read every listing. Its next start is the first with the repair.
fn synced_device(hides_a_folder: bool) -> NativeCallbackHost {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    crate::test_host::migrate_schema_proto(&host, &mut state);
    seed_synced_ctr(&host, &mut state, "org-root", None, "write", true, None);
    for index in 0..FOLDERS {
        let id = folder(index);
        seed_synced_ctr(
            &host,
            &mut state,
            &id,
            Some("org-root"),
            "write",
            false,
            None,
        );
    }
    exec(
        &host,
        &format!(
            r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id,
                 watermark_updated_at, watermark_id, cursor_format, updated_at, checked_at)
               SELECT 'container_parent', 'parent:' || id, '{T0}', 'f-999', 2, '{T0}', '{T0}'
                 FROM "containers"
               UNION ALL SELECT 'container_parent', 'root', '{T0}', 'org-root', 2, '{T0}', '{T0}'
               UNION ALL SELECT 'container_documents', id, '{T0}', 'd', 2, '{T0}', '{T0}'
                 FROM "containers""#
        ),
    );
    if hides_a_folder {
        exec(
            &host,
            r#"INSERT INTO "container_hydration_tombstones" (container_id, reason, updated_at)
               VALUES ('hidden', 'access_revoked', 'then')"#,
        );
    }
    exec(
        &host,
        r#"DELETE FROM "local_repairs" WHERE name = 'hidden_folders_1'"#,
    );
    host
}

/// The requests of a start of the app, by path, until the sync has nothing to do.
fn requests_of_a_start(host: &NativeCallbackHost) -> BTreeMap<String, usize> {
    let mut state = WasmEngineState::new();
    crate::test_host::migrate_schema_proto(host, &mut state);
    for (method, params) in [
        (
            "syncInit",
            json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" }),
        ),
        (
            "syncSetSession",
            json!({
                "userId": "u-1", "token": "tok", "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 },
            }),
        ),
        // The page asks for a listing right after it has set the session.
        ("syncRequestCrawl", json!({})),
    ] {
        let _ = call_ok(host, &mut state, method, &params);
    }
    let sends = |step: &Value| {
        step["effects"]
            .as_array()
            .is_some_and(|all| all.iter().any(|effect| effect["type"] == "sendHttp"))
    };
    let mut requests = BTreeMap::new();
    let mut step = json!({});
    loop {
        if !sends(&step) {
            step = call_ok(host, &mut state, "syncStep", &json!({}));
            if !sends(&step) {
                return requests;
            }
        }
        let (id, _, url, body) = first_http(&step);
        let path = url.trim_start_matches("https://api.example").to_owned();
        *requests.entry(path).or_default() += 1;
        assert!(requests.values().sum::<usize>() < 2_000, "{requests:?}");
        let answer = if url.contains("/organization-memberships") {
            json!({ "memberships": [], "revision": "rev-0" })
        } else {
            let lanes = body["lanes"].as_array().cloned().unwrap_or_default();
            json!({ "results": lanes.iter().map(page).collect::<Vec<_>>() })
        };
        step = deliver_json(host, &mut state, id, 200, &answer);
    }
}

#[test]
fn the_repair_for_hidden_folders_is_cheap_for_a_device_with_500_folders() {
    let [usual, hiding] = [false, true].map(|hides_a_folder| {
        let host = synced_device(hides_a_folder);
        [(); 2].map(|()| requests_of_a_start(&host))
    });
    println!("usual {usual:?}\nhiding {hiding:?}");
    let total = |requests: &BTreeMap<String, usize>| requests.values().sum::<usize>();
    // Without these two, a start that asks for nothing would pass as cheap.
    let listings = |requests: &BTreeMap<String, usize>| {
        requests
            .get("/containers/parent-lanes/query")
            .copied()
            .unwrap_or(0)
    };
    assert!(listings(&usual[0]) > 0, "{usual:?}");
    assert!(listings(&hiding[0]) > listings(&usual[0]), "{hiding:?}");
    assert!(
        total(&hiding[0]) - total(&usual[0]) <= 60,
        "usual {usual:?}, hiding {hiding:?}"
    );
    // The repair is made once, and a folder that stays hidden costs nothing.
    assert_eq!(hiding[1], usual[1]);
}

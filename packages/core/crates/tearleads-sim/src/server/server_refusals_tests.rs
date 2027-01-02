//! What the simulated server asks of a body, against the API's own description.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};

use crate::app_register::RequestSession;
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::server_refusals::{refuse_malformed, required_fields, whole_body};
use crate::server_types::SimServer;

const OPENAPI: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../generated/openapi.json"
);

/// The routes whose bodies the simulated server checks, with the fields that the
/// API requires.
fn described() -> Vec<(String, Vec<String>)> {
    let text = std::fs::read_to_string(OPENAPI).expect("generated/openapi.json");
    let api: Value = serde_json::from_str(&text).unwrap();
    let checked = |path: &&String| !required_fields(path).is_empty();
    let paths = api["paths"].as_object().unwrap();
    paths
        .keys()
        .filter(checked)
        .map(|path| {
            let mut schema =
                &paths[path]["post"]["requestBody"]["content"]["application/json"]["schema"];
            if let Some(name) = schema["$ref"].as_str() {
                schema = api.pointer(name.trim_start_matches('#')).unwrap();
            }
            let names = schema["required"].as_array().unwrap().iter();
            let names = names.map(|name| name.as_str().unwrap().to_owned());
            (path.clone(), names.collect())
        })
        .collect()
}

#[test]
fn the_server_asks_for_what_the_api_requires() {
    let described = described();
    assert_eq!(described.len(), 15);
    for (path, required) in described {
        assert_eq!(required_fields(&path), required, "{path}");
    }
}

#[test]
fn a_body_without_a_required_field_is_refused() {
    let mut server = SimServer::default();
    let mut answer = |path: &str, body: &Value| {
        let request = HttpRequest {
            method: HttpMethod::Post,
            url: path.to_owned(),
            headers: Vec::new(),
            body: body.to_string().into_bytes(),
        };
        refuse_malformed(&mut server, &request, path).map_err(|refused| refused.status)
    };
    for (path, required) in described() {
        let given = json!({ "fingerprint": "a", "signature": "b", "lanes": [1], "items": [1] });
        let whole = whole_body(&path, &given);
        assert_eq!(answer(&path, &whole), Ok(()), "{path}");
        for name in required {
            let mut partial = whole.clone();
            partial.as_object_mut().unwrap().remove(&name);
            for path in [path.clone(), format!("{path}?readModelCursor=1")] {
                assert_eq!(answer(&path, &partial), Err(400), "{path} without {name}");
            }
        }
    }
    let nothing_asked = json!({ "lanes": [] });
    assert_eq!(
        answer("/containers/documents/query", &nothing_asked),
        Err(400)
    );
    assert_eq!(answer("/auth/ws-ticket", &Value::Null), Ok(()));
}

/// An engine that leaves out a field gets a refusal that it may take for one of
/// the many it lives with, so the world itself has to notice.
#[test]
fn a_world_reports_a_malformed_request() -> Result<(), SimError> {
    let mut world = AppWorld::new(0x58, &["laptop"])?;
    world.start_all()?;
    let recite = format!("/containers/{}/recite", world.root_folder_id()?);
    let laptop = world.device("laptop")?;
    laptop.send_request(HttpMethod::Post, &recite, &json!({}), RequestSession::Own)?;
    let report = world.settle().unwrap_err().to_string();
    assert!(report.contains(&recite), "{report}");
    Ok(())
}

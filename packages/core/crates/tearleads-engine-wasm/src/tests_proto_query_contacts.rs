//! Tests of `EngineQueryService/ListContacts`: how many it returns, and what it
//! says about the documents behind them.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::engine::v1::{ListContactsRequest, ListContactsResponse};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

const LIST: &str = "tearleads.engine.v1.EngineQueryService/ListContacts";

fn sql(h: &ProtoHarness, statement: &str) -> TestRes<()> {
    HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: statement.to_owned(),
        bindings: Vec::new(),
    })?;
    Ok(())
}

#[test]
fn contacts_are_cut_off_only_at_a_limit_that_the_caller_states() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    sql(
        &h,
        r#"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5200)
           INSERT INTO "contact_projection"
             (local_id, container_id, first_name, last_name, nickname, birthday, is_self, updated_at)
           SELECT 'contact-' || i, 'people', 'First', 'Last', '', '', 0, '2026-01-01T00:00:00.000Z'
           FROM n"#,
    )?;
    let mut request = ListContactsRequest {
        container_id: Some("people".to_owned()),
        limit: None,
    };
    let all: ListContactsResponse = h.call(LIST, &request)?;
    assert_eq!(all.contacts.len(), 5200);
    for (limit, listed) in [(3, 3), (5100, 5100)] {
        request.limit = Some(limit);
        let page: ListContactsResponse = h.call(LIST, &request)?;
        assert_eq!(page.contacts.len(), listed);
    }
    Ok(())
}

#[test]
fn a_contact_carries_the_access_and_remote_id_of_its_document() -> TestRes<()> {
    // No document is behind "bare", so there is nothing to write to.
    let mut h = ProtoHarness::open_migrated()?;
    sql(
        &h,
        r#"INSERT INTO "contact_projection"
             (local_id, container_id, first_name, last_name, nickname, birthday, is_self, updated_at)
           VALUES ('reader', 'people', 'A', '', '', '', 0, '2026-01-01T00:00:00.000Z'),
                  ('bare', 'people', 'B', '', '', '', 0, '2026-01-01T00:00:00.000Z')"#,
    )?;
    sql(
        &h,
        r#"INSERT INTO "document_projection" (local_id, document_id, container_id, document_kind, title, updated_at)
           VALUES ('reader', 'remote-reader', 'people', 'contact', 'A', '2026-01-01T00:00:00.000Z')"#,
    )?;
    sql(
        &h,
        r#"INSERT INTO "documents" (app_kind, local_id, document_id, effective_access_level, updated_at)
           VALUES ('documents', 'reader', 'remote-reader', 'read', '2026-01-01T00:00:00.000Z')"#,
    )?;
    let all: ListContactsResponse = h.call(LIST, &ListContactsRequest::default())?;
    let seen: Vec<_> = all
        .contacts
        .iter()
        .map(|c| {
            (
                c.local_id.as_str(),
                c.document_id.as_deref(),
                c.effective_access_level.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        seen,
        [
            ("reader", Some("remote-reader"), Some("read")),
            ("bare", None, Some("read"))
        ]
    );
    Ok(())
}

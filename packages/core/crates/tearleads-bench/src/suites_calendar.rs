//! Calendar projection benchmarks (`tearleads-client` over `tearleads-sqlite`):
//! one changed event in a calendar of 500 and of 5,000, the most a document
//! projects. Ten times the events should cost about ten times as much.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, replace_document_calendar,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::bench_case::{BenchCase, BenchCaseMeta, BenchSuiteGroup, PhasedOp, SuiteBuilder, meta};

const LOCAL_ID: &str = "calendar-bench";

const CALENDAR_CASES: &[BenchCaseMeta] = &[
    meta("calendar.replace-one-changed-500", 10),
    meta("calendar.replace-one-changed-5000", 2),
];

fn index_entry() -> DocumentCalendarIndexEntry {
    DocumentCalendarIndexEntry {
        local_id: LOCAL_ID.to_owned(),
        index_version: 1,
        snapshot_end_version: "vv".to_owned(),
        is_calendar_source: true,
        calendar_color: None,
        calendar_description: None,
        calendar_time_zone: None,
    }
}

fn event(row: usize) -> DocumentCalendarItem {
    DocumentCalendarItem {
        local_id: LOCAL_ID.to_owned(),
        item_key: format!("event:{row:05}"),
        category: "event".to_owned(),
        title: format!("Standup {row}"),
        all_day: true,
        start_date: "2026-07-10".to_owned(),
        start_time: None,
        end_date: "2026-07-10".to_owned(),
        end_time: None,
        time_zone: None,
        location: "Room 4".to_owned(),
        notes: "Agenda and follow-ups".to_owned(),
        repeat: String::new(),
        repeat_interval: 1,
        repeat_until: None,
        exdates: String::new(),
        row_id: Some(format!("{row:05}")),
    }
}

/// A stored calendar, one event of which is retitled each iteration.
struct ReplaceOneChanged {
    conn: NativeSqliteConnection,
    items: Vec<DocumentCalendarItem>,
    step: usize,
    title: String,
}

impl ReplaceOneChanged {
    /// Stores `count` events whose document order is the reverse of the order
    /// of their keys, in which the stored rows come back.
    fn stored(count: usize) -> Result<Self, String> {
        let mut conn = NativeSqliteConnection::open_memory().map_err(|err| err.to_string())?;
        ensure_full_database_schema(&mut conn, 1_765_000_000_000).map_err(|err| err.to_string())?;
        let items: Vec<_> = (0..count).rev().map(event).collect();
        replace_document_calendar(&mut conn, &index_entry(), &items)
            .map_err(|err| err.to_string())?;
        Ok(Self {
            conn,
            items,
            step: 0,
            title: String::new(),
        })
    }
}

impl PhasedOp for ReplaceOneChanged {
    fn prepare(&mut self) -> Result<(), String> {
        self.step += 1;
        self.title = format!("Retitled {}", self.step);
        let at = self.step % self.items.len();
        let item = self.items.get_mut(at).ok_or("the calendar is empty")?;
        item.title.clone_from(&self.title);
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        replace_document_calendar(&mut self.conn, &index_entry(), &self.items)
            .map_err(|err| err.to_string())
    }

    fn verify(&mut self) -> Result<(), String> {
        let found = self
            .conn
            .exec(&SqlQuery {
                sql: r#"SELECT 1 AS found FROM "document_calendar_items"
                        WHERE local_id = ?1 AND title = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(LOCAL_ID.to_owned()),
                    SqlValue::Text(self.title.clone()),
                ],
            })
            .map_err(|err| err.to_string())?;
        if found.rows.len() == 1 {
            Ok(())
        } else {
            Err("the retitled event was not stored".to_owned())
        }
    }
}

fn push_calendar_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    for (case, count) in CALENDAR_CASES.iter().zip([500, 5_000]) {
        cases.push(BenchCase::phased(
            case.id,
            "calendar",
            case.iterations,
            ReplaceOneChanged::stored(count)?,
        ));
    }
    Ok(())
}

/// Returns the lazy suite descriptor of the calendar projection benchmarks.
#[must_use]
pub(crate) fn calendar_suite_group() -> BenchSuiteGroup {
    BenchSuiteGroup {
        suite: "calendar",
        cases: CALENDAR_CASES,
        builder: SuiteBuilder::Fallible(push_calendar_cases),
    }
}

//! RPC handler for `tearleads.client.v1.ClientPersistenceService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, wire_enums};

use crate::ClientError;
use crate::persistence::availability::{DatabaseFailureKind, classify_database_error_chain};
use crate::persistence::calendar::{CalendarSourceMetadata, NormalizedCalendarItem};

wire_enums! {
    DatabaseFailureKind = proto::DatabaseFailureKind { Busy, Unavailable, Failed };
}

pub(crate) struct ClientPersistenceHandler;

impl proto::ClientPersistenceServiceHandler for ClientPersistenceHandler {
    type Error = ClientError;

    fn classify_database_error_chain(
        &self,
        request: proto::ClassifyDatabaseErrorChainRequest,
    ) -> Result<proto::ClassifyDatabaseErrorChainResponse, Self::Error> {
        let kind = classify_database_error_chain(
            &request.messages,
            request.has_unavailable_error_instance,
            &request.busy_message,
        );
        let kind = kind.to_wire();
        Ok(proto::ClassifyDatabaseErrorChainResponse { kind })
    }
}

impl From<NormalizedCalendarItem> for proto::NormalizedCalendarItemMessage {
    fn from(item: NormalizedCalendarItem) -> Self {
        Self {
            all_day: item.all_day,
            category: item.category,
            end_date: item.end_date,
            end_time: item.end_time,
            exdates: item.exdates,
            item_key: item.item_key,
            location: item.location,
            notes: item.notes,
            repeat: item.repeat,
            repeat_interval: item.repeat_interval,
            repeat_until: item.repeat_until,
            row_id: item.row_id,
            start_date: item.start_date,
            start_time: item.start_time,
            time_zone: item.time_zone,
            title: item.title,
        }
    }
}

impl From<CalendarSourceMetadata> for proto::CalendarSourceMetadataMessage {
    fn from(source: CalendarSourceMetadata) -> Self {
        Self {
            color: source.color,
            description: source.description,
            time_zone: source.time_zone,
        }
    }
}

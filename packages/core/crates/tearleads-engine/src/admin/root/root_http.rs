//! How a `/root` list or detail is asked for.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
use super::wire::push_query_param;
use crate::sync::SyncError;

/// A `/root` path and its query, whose parameters keep the order they are added in.
pub(super) struct RootRequest(String);

impl RootRequest {
    pub(super) fn new(path: impl Into<String>) -> Self {
        Self(path.into())
    }

    /// Adds a parameter, unless it is absent or empty.
    pub(super) fn text(mut self, name: &str, value: Option<&str>) -> Self {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            push_query_param(&mut self.0, name, value);
        }
        self
    }

    pub(super) fn limit(self, limit: Option<u32>) -> Self {
        self.text("limit", limit.map(|limit| limit.to_string()).as_deref())
    }

    pub(super) fn page(self, cursor: Option<&str>, limit: Option<u32>) -> Self {
        self.text("cursor", cursor).limit(limit)
    }

    pub(super) fn get<T, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
        self,
        client: &mut AdminHttpClient<'_, H, K>,
        parse: fn(&Value) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        parse(&client.get_json(&self.0, true)?)
    }
}

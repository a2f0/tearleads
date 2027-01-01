//! How a `/root` endpoint is asked.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpMethod, HttpPort};

use super::http::AdminHttpClient;
use super::root_wire::Shape;
use super::wire::push_query_param;
use crate::sync::SyncError;

/// A request without a body, and the form of its answer.
pub(super) struct RootRequest {
    method: HttpMethod,
    /// The path and its query, whose parameters keep the order they are added in.
    path: String,
    answer: &'static Shape,
}

impl RootRequest {
    pub(super) fn new(method: HttpMethod, path: impl Into<String>, answer: &'static Shape) -> Self {
        Self {
            method,
            path: path.into(),
            answer,
        }
    }

    pub(super) fn get(path: impl Into<String>, answer: &'static Shape) -> Self {
        Self::new(HttpMethod::Get, path, answer)
    }

    /// Adds a parameter, unless it is absent or empty.
    pub(super) fn text(mut self, name: &str, value: Option<&str>) -> Self {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            push_query_param(&mut self.path, name, value);
        }
        self
    }

    pub(super) fn limit(self, limit: Option<u32>) -> Self {
        self.text("limit", limit.map(|limit| limit.to_string()).as_deref())
    }

    pub(super) fn page(self, cursor: Option<&str>, limit: Option<u32>) -> Self {
        self.text("cursor", cursor).limit(limit)
    }

    /// Sends the request as the signed-in user and returns the checked answer.
    pub(super) fn send<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
        self,
        client: &mut AdminHttpClient<'_, H, K>,
    ) -> Result<Value, SyncError> {
        let answer = client.as_sync_client_mut().send_json_with_prep_retry(
            self.method,
            &self.path,
            None,
            true,
        )?;
        self.answer.check(&answer)?;
        Ok(answer)
    }
}

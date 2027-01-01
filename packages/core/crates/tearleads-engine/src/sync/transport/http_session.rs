//! Actor-bound HTTP session types (`SessionRetryIdentity.tla`).

use crate::sync::SyncError;

/// Single-use WebSocket ticket returned by `POST /auth/verify`, paired with
/// its issuance timestamp so a ticket can never exist without an age check.
#[derive(Clone, PartialEq, Eq)]
pub struct LoginWsTicket {
    /// Opaque single-use ticket string.
    pub ticket: String,
    /// Epoch milliseconds when `ticket` was issued.
    pub issued_at_ms: u64,
}

tearleads_core::debug_fields! { LoginWsTicket { ticket: "[REDACTED]", issued_at_ms } }

/// Actor-bound authenticated session state (`SessionRetryIdentity.tla`).
#[derive(Clone, PartialEq, Eq)]
pub struct SessionContext {
    /// Authenticated user ID bound to this session.
    pub user_id: String,
    /// Bearer session token.
    pub token: String,
    /// Epoch milliseconds when this session token was issued.
    pub issued_at_ms: u64,
    /// Optional single-use WebSocket ticket returned by `POST /auth/verify`.
    pub login_ws_ticket: Option<LoginWsTicket>,
}

tearleads_core::debug_fields! { SessionContext {
    user_id, token: "[REDACTED]", issued_at_ms, login_ws_ticket
} }

impl SessionContext {
    /// Replaces this session's token after a renewal, refusing any actor change
    /// per `SessionRetryIdentity.tla`.
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] if `renewed.user_id != self.user_id`.
    pub fn apply_renewal(&mut self, renewed: Self) -> Result<(), SyncError> {
        if renewed.user_id != self.user_id {
            return Err(SyncError::session_actor_changed(
                self.user_id.clone(),
                renewed.user_id,
            ));
        }
        *self = renewed;
        Ok(())
    }
}

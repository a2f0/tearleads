//! Actor-bound HTTP session types (`SessionRetryIdentity.tla`).

use super::SyncError;

/// Single-use WebSocket ticket returned by `POST /auth/verify`, paired with
/// its issuance timestamp so a ticket can never exist without an age check.
#[derive(Clone, PartialEq, Eq)]
pub struct LoginWsTicket {
    /// Opaque single-use ticket string.
    pub ticket: String,
    /// Epoch milliseconds when `ticket` was issued.
    pub issued_at_ms: u64,
}

impl std::fmt::Debug for LoginWsTicket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginWsTicket")
            .field("ticket", &"[REDACTED]")
            .field("issued_at_ms", &self.issued_at_ms)
            .finish()
    }
}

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

impl std::fmt::Debug for SessionContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionContext")
            .field("user_id", &self.user_id)
            .field("token", &"[REDACTED]")
            .field("issued_at_ms", &self.issued_at_ms)
            .field("login_ws_ticket", &self.login_ws_ticket)
            .finish()
    }
}

impl SessionContext {
    /// Replaces this session's token after a renewal, refusing any actor change
    /// per `SessionRetryIdentity.tla`.
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] if `renewed.user_id != self.user_id`.
    pub fn apply_renewal(&mut self, renewed: Self) -> Result<(), SyncError> {
        if renewed.user_id != self.user_id {
            return Err(SyncError::SessionActorChanged {
                expected_user_id: self.user_id.clone(),
                actual_user_id: renewed.user_id,
            });
        }
        *self = renewed;
        Ok(())
    }
}

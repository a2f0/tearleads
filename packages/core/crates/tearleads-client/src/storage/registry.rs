//! Bounded in-memory registry of active [`StorageSession`] instances.

use std::sync::{Mutex, OnceLock};

use crate::ClientError;

use super::StorageSession;

/// Maximum concurrent storage sessions retained in the process-global FFI
/// registry to bound linear memory on `wasm32`.
pub const MAX_STORAGE_SESSIONS: usize = 64;

/// Maximum byte length of a `scope_key` retained in a [`StorageSession`].
pub const MAX_SCOPE_KEY_LEN: usize = 256;

/// Bounded in-memory registry of active [`StorageSession`] instances.
#[derive(Debug, Default)]
pub struct StorageSessionRegistry {
    next_id: u64,
    sessions: Vec<(u64, StorageSession)>,
}

impl StorageSessionRegistry {
    /// Creates an empty storage session registry.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            next_id: 0,
            sessions: Vec::new(),
        }
    }

    /// Opens and stores a fresh [`StorageSession`] scoped to `scope_key`.
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] when `scope_key` is invalid or
    /// the registry is at [`MAX_STORAGE_SESSIONS`] capacity.
    pub fn open(&mut self, scope_key: String) -> Result<(u64, u64), ClientError> {
        validate_scope_key(&scope_key)?;
        if self.sessions.len() >= MAX_STORAGE_SESSIONS {
            return Err(ClientError::InvalidArgument(format!(
                "storage session capacity exceeded ({MAX_STORAGE_SESSIONS} active sessions)"
            )));
        }
        self.next_id = self.next_id.saturating_add(1);
        let id = self.next_id;
        let session = StorageSession::new(id, scope_key);
        let revision = session.revision();
        self.sessions.push((id, session));
        Ok((id, revision))
    }

    /// Looks up a mutable session by `session_id` and owning `scope_key`.
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] when no matching session exists.
    pub fn get_mut(
        &mut self,
        session_id: u64,
        scope_key: &str,
    ) -> Result<&mut StorageSession, ClientError> {
        validate_scope_key(scope_key)?;
        self.sessions
            .iter_mut()
            .find(|(id, session)| *id == session_id && session.scope_key() == scope_key)
            .map(|(_, session)| session)
            .ok_or_else(|| {
                ClientError::InvalidArgument(format!(
                    "storage session {session_id} not found for scope"
                ))
            })
    }

    /// Closes `session_id` if owned by `scope_key`.
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] when `scope_key` is invalid.
    pub fn close(&mut self, session_id: u64, scope_key: &str) -> Result<bool, ClientError> {
        validate_scope_key(scope_key)?;
        if let Some(pos) = self
            .sessions
            .iter()
            .position(|(id, session)| *id == session_id && session.scope_key() == scope_key)
        {
            self.sessions.remove(pos);
            return Ok(true);
        }
        Ok(false)
    }

    /// Number of currently active sessions.
    #[must_use]
    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    /// Returns `true` when no sessions are active.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
}

fn validate_scope_key(scope_key: &str) -> Result<(), ClientError> {
    if scope_key.is_empty() {
        return Err(ClientError::InvalidArgument(
            "scope_key must not be empty".to_owned(),
        ));
    }
    if scope_key.len() > MAX_SCOPE_KEY_LEN {
        return Err(ClientError::InvalidArgument(format!(
            "scope_key exceeds maximum length of {MAX_SCOPE_KEY_LEN} bytes"
        )));
    }
    Ok(())
}

static GLOBAL_STORAGE_REGISTRY: OnceLock<Mutex<StorageSessionRegistry>> = OnceLock::new();

pub(crate) fn with_global_storage_registry<R>(
    operation: impl FnOnce(&mut StorageSessionRegistry) -> Result<R, ClientError>,
) -> Result<R, ClientError> {
    let mutex = GLOBAL_STORAGE_REGISTRY.get_or_init(|| Mutex::new(StorageSessionRegistry::new()));
    let mut guard = mutex
        .lock()
        .map_err(|_| ClientError::InvalidArgument("storage session lock poisoned".to_owned()))?;
    operation(&mut guard)
}

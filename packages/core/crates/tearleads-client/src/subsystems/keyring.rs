//! Active install user-encryption-keys scope tracking state machine
//! (`installDeviceState.ts`).

/// Local storage + user identity scope owning unwrapped user-key-epoch secrets.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EncryptionKeyScope {
    /// Local database identifier, if open.
    pub database_id: Option<String>,
    /// Root identity signing key fingerprint, if present.
    pub root_fingerprint: Option<String>,
    /// User identifier, if authenticated.
    pub user_id: Option<String>,
}

impl EncryptionKeyScope {
    /// Whether all three scope identifiers are present.
    #[must_use]
    pub const fn is_complete(&self) -> bool {
        self.database_id.is_some() && self.root_fingerprint.is_some() && self.user_id.is_some()
    }

    /// Whether both scopes are complete and identical.
    #[must_use]
    pub fn same_complete(&self, other: &Self) -> bool {
        self.is_complete() && self == other
    }
}

/// Lifecycle status of the active install's unwrapped user-key-epoch secrets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserEncryptionKeysStatus {
    /// Scope has not been hydrated from storage yet.
    Unhydrated,
    /// Scope has no enrolled keys.
    Unenrolled,
    /// Scope holds unwrapped secret keys.
    Enrolled,
    /// Install device was removed; terminal for this scope.
    Removed,
    /// Holder disposed; only a complete `SetScope` reopens it.
    Disposed,
}

/// Event for [`UserEncryptionKeysStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserEncryptionKeysEventKind {
    /// Active scope changed.
    SetScope,
    /// Adopt unwrapped keys for `event_scope`.
    AdoptEnrolled,
    /// Mark `event_scope` unenrolled.
    MarkUnenrolled,
    /// Mark `event_scope` removed.
    MarkRemoved,
    /// Dispose holder.
    Dispose,
}

/// Result of one user-encryption-keys state transition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserEncryptionKeysTransition {
    /// Next lifecycle status.
    pub status: UserEncryptionKeysStatus,
    /// Next scope.
    pub scope: EncryptionKeyScope,
    /// Whether caller replaces stored secret keys with the event's keys.
    pub use_event_keys: bool,
    /// Whether state changed.
    pub changed: bool,
}

impl UserEncryptionKeysTransition {
    const fn stay(status: UserEncryptionKeysStatus, scope: EncryptionKeyScope) -> Self {
        Self {
            status,
            scope,
            use_event_keys: false,
            changed: false,
        }
    }

    const fn move_to(
        status: UserEncryptionKeysStatus,
        scope: EncryptionKeyScope,
        use_event_keys: bool,
    ) -> Self {
        Self {
            status,
            scope,
            use_event_keys,
            changed: true,
        }
    }
}

fn apply_set_scope(
    status: UserEncryptionKeysStatus,
    current_scope: EncryptionKeyScope,
    event_scope: EncryptionKeyScope,
) -> UserEncryptionKeysTransition {
    if !event_scope.is_complete() {
        return if status == UserEncryptionKeysStatus::Unhydrated && !current_scope.is_complete() {
            UserEncryptionKeysTransition::stay(status, current_scope)
        } else {
            UserEncryptionKeysTransition::move_to(
                UserEncryptionKeysStatus::Unhydrated,
                EncryptionKeyScope::default(),
                false,
            )
        };
    }
    if current_scope.same_complete(&event_scope) {
        UserEncryptionKeysTransition::stay(status, current_scope)
    } else {
        UserEncryptionKeysTransition::move_to(
            UserEncryptionKeysStatus::Unhydrated,
            event_scope,
            false,
        )
    }
}

/// Pure transition for user encryption keys scope tracking (metadata-only; raw
/// secret bytes stay on the caller's side and never enter the RPC layer).
#[must_use]
pub fn transition_user_encryption_keys(
    status: UserEncryptionKeysStatus,
    current_scope: EncryptionKeyScope,
    current_key_count: u32,
    event_kind: UserEncryptionKeysEventKind,
    event_scope: EncryptionKeyScope,
    event_key_count: u32,
    keys_equal: bool,
) -> UserEncryptionKeysTransition {
    if event_kind == UserEncryptionKeysEventKind::Dispose {
        return if status == UserEncryptionKeysStatus::Disposed {
            UserEncryptionKeysTransition::stay(status, current_scope)
        } else {
            UserEncryptionKeysTransition::move_to(
                UserEncryptionKeysStatus::Disposed,
                EncryptionKeyScope::default(),
                false,
            )
        };
    }

    if status == UserEncryptionKeysStatus::Disposed {
        return if event_kind == UserEncryptionKeysEventKind::SetScope && event_scope.is_complete() {
            UserEncryptionKeysTransition::move_to(
                UserEncryptionKeysStatus::Unhydrated,
                event_scope,
                false,
            )
        } else {
            UserEncryptionKeysTransition::stay(status, current_scope)
        };
    }

    if event_kind == UserEncryptionKeysEventKind::SetScope {
        return apply_set_scope(status, current_scope, event_scope);
    }

    if !event_scope.is_complete() {
        return UserEncryptionKeysTransition::stay(status, current_scope);
    }

    let same_scope = current_scope.same_complete(&event_scope);
    let stale_scope = current_scope.is_complete() && !same_scope;

    match event_kind {
        UserEncryptionKeysEventKind::MarkRemoved => {
            if same_scope && status != UserEncryptionKeysStatus::Removed {
                UserEncryptionKeysTransition::move_to(
                    UserEncryptionKeysStatus::Removed,
                    event_scope,
                    false,
                )
            } else {
                UserEncryptionKeysTransition::stay(status, current_scope)
            }
        }
        UserEncryptionKeysEventKind::MarkUnenrolled => {
            if stale_scope || (same_scope && status != UserEncryptionKeysStatus::Unhydrated) {
                UserEncryptionKeysTransition::stay(status, current_scope)
            } else {
                UserEncryptionKeysTransition::move_to(
                    UserEncryptionKeysStatus::Unenrolled,
                    event_scope,
                    false,
                )
            }
        }
        UserEncryptionKeysEventKind::AdoptEnrolled => {
            if stale_scope
                || (same_scope
                    && (status == UserEncryptionKeysStatus::Removed
                        || (status == UserEncryptionKeysStatus::Enrolled
                            && (event_key_count < current_key_count || keys_equal))))
            {
                return UserEncryptionKeysTransition::stay(status, current_scope);
            }
            UserEncryptionKeysTransition::move_to(
                UserEncryptionKeysStatus::Enrolled,
                event_scope,
                true,
            )
        }
        UserEncryptionKeysEventKind::SetScope | UserEncryptionKeysEventKind::Dispose => {
            UserEncryptionKeysTransition::stay(status, current_scope)
        }
    }
}

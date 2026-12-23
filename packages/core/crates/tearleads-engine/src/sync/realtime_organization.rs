//! Whether the server announces the changes of the organization that this device declared.
//! Until it has confirmed that, a change is announced to nobody here.

use crate::sync::realtime::RealtimeController;
use crate::sync::ws_codec::WsServerMessage;

/// An organization that this device has declared on an open connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnouncedOrganization {
    /// The organization.
    pub organization_id: String,
    /// The declaration. No two have the same ID, on whichever connection.
    pub declaration_id: String,
}

/// Whether the server announces the changes of an organization on this connection.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(in crate::sync) enum OrganizationInterest {
    /// None was declared.
    #[default]
    Undeclared,
    /// The server has not confirmed it, or announces nothing of it any more.
    Declared(AnnouncedOrganization),
    /// It announces each change from here on.
    Confirmed(AnnouncedOrganization),
}

/// What the server says of the declared organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum OrganizationInterestEvent<'a> {
    Acknowledged {
        declaration_id: &'a str,
        authorized: bool,
    },
    Revoked {
        organization_id: &'a str,
    },
}

impl OrganizationInterest {
    pub(in crate::sync) fn declared(organization_id: Option<&str>, declaration_id: &str) -> Self {
        organization_id.map_or(Self::Undeclared, |organization_id| {
            Self::Declared(AnnouncedOrganization {
                organization_id: organization_id.to_owned(),
                declaration_id: declaration_id.to_owned(),
            })
        })
    }

    pub(in crate::sync) fn organization_id(&self) -> Option<&str> {
        match self {
            Self::Undeclared => None,
            Self::Declared(it) | Self::Confirmed(it) => Some(&it.organization_id),
        }
    }

    /// The state after `event`.
    #[must_use]
    pub(in crate::sync) fn after(self, event: OrganizationInterestEvent<'_>) -> Self {
        match (self, event) {
            (
                Self::Declared(it),
                OrganizationInterestEvent::Acknowledged {
                    declaration_id,
                    authorized: true,
                },
            ) if it.declaration_id == declaration_id => Self::Confirmed(it),
            (Self::Confirmed(it), OrganizationInterestEvent::Revoked { organization_id })
                if it.organization_id == organization_id =>
            {
                Self::Declared(it)
            }
            (state, _) => state,
        }
    }
}

impl RealtimeController {
    /// The organization whose changes the server announces on this connection, if any.
    #[must_use]
    pub const fn announced_organization(&self) -> Option<&AnnouncedOrganization> {
        match &self.organization {
            OrganizationInterest::Confirmed(it) => Some(it),
            OrganizationInterest::Undeclared | OrganizationInterest::Declared(_) => None,
        }
    }

    pub(in crate::sync) fn note_organization(&mut self, msg: &WsServerMessage) {
        let event = match msg {
            WsServerMessage::KnownOrganizationsAck {
                declaration_id,
                authorized,
                ..
            } => OrganizationInterestEvent::Acknowledged {
                declaration_id,
                authorized: *authorized,
            },
            WsServerMessage::OrganizationReadModelAccessRevoked { organization_id } => {
                OrganizationInterestEvent::Revoked { organization_id }
            }
            _ => return,
        };
        self.organization = std::mem::take(&mut self.organization).after(event);
    }
}

#[cfg(test)]
#[path = "realtime_organization_tests.rs"]
mod tests;

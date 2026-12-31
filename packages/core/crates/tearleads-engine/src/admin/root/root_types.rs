//! Typed models for root admin identities, organizations, data-usage reports,
//! pending blob deletions, RevenueCat webhook events, and root audit trail.

#[cfg(feature = "billing")]
use super::org_billing_types::{OrganizationBillingHistoryEntry, OrganizationBillingStatus};
use super::org_usage::OrganizationDataUsage;

/// Operator roster summary attached to identity/organization root rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootRosterEntry {
    /// `"active"` or `"disabled"`.
    pub status: String,
    /// Whether the identity holds an open billable-seat assignment.
    pub holds_seat: bool,
    /// Timestamp when the member joined.
    pub joined_at: String,
    /// Timestamp when disabled, if any.
    pub disabled_at: Option<String>,
    /// Timestamp when sync was paused by the member, if any.
    pub sync_paused_at: Option<String>,
}

/// Operator-facing view of one registered identity (`GET /root/identities`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentitySummary {
    /// User UUID.
    pub user_id: String,
    /// Personal/default organization UUID.
    pub default_organization_id: String,
    /// SHA-256 hex signing key fingerprint.
    pub signing_key_fingerprint: String,
    /// Whether this identity holds root privileges.
    pub is_root: bool,
    /// Creation timestamp.
    pub created_at: String,
    /// Most recent activity timestamp, if any.
    pub last_active_at: Option<String>,
    /// Source IP recorded at registration, if any.
    pub registration_source_ip_address: Option<String>,
    /// Timestamp when suspended by an operator, if currently suspended.
    pub suspended_at: Option<String>,
}

/// Paged response from `GET /root/identities`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentitiesPage {
    /// Identity rows in this page.
    pub identities: Vec<RootIdentitySummary>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// Live session row in `GET /root/identities/{userId}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentitySession {
    /// SHA-256 hex session digest identifier.
    pub id: String,
    /// Session creation timestamp.
    pub created_at: String,
    /// Most recent activity timestamp.
    pub last_active_at: String,
    /// Distinct IP addresses observed for this session.
    pub ip_addresses: Vec<String>,
    /// Most recent observed IP address, if any.
    pub last_active_ip: Option<String>,
    /// Signing key fingerprint associated with this session.
    pub signing_key_fingerprint: String,
}

/// Detailed identity response from `GET /root/identities/{userId}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentityDetail {
    /// Identity metadata.
    pub identity: RootIdentitySummary,
    /// Active sessions for this identity.
    pub sessions: Vec<RootIdentitySession>,
}

/// Billing summary shared by root identity-organization and org detail views.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationBillingSummary {
    /// Billing status.
    pub status: OrganizationBillingStatus,
    /// Licensed seat count.
    pub seat_count: u64,
    /// Billing provider name, if set.
    pub provider: Option<String>,
    /// Trial end timestamp, if any.
    pub trial_ends_at: Option<String>,
    /// Current paid period end timestamp, if any.
    pub current_period_ends_at: Option<String>,
    /// Disabled timestamp, if any.
    pub disabled_at: Option<String>,
    /// Purge-after timestamp, if any.
    pub purge_after: Option<String>,
    /// Purged-at timestamp, if already purged.
    pub purged_at: Option<String>,
}

/// One organization entry from `GET /root/identities/{userId}/organizations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentityOrganization {
    /// Organization UUID.
    pub organization_id: String,
    /// Creation timestamp.
    pub created_at: String,
    /// Whether this is the identity's default personal organization.
    pub is_default_organization: bool,
    /// Roster entry for this identity in this organization.
    pub roster: RootRosterEntry,
    /// Optional billing summary.
    #[cfg(feature = "billing")]
    pub billing: Option<RootOrganizationBillingSummary>,
}

/// Compact organization summary row (`GET /root/organizations`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationSummary {
    /// Organization UUID.
    pub organization_id: String,
    /// Creation timestamp.
    pub created_at: String,
    /// Current billing status, if a billing row exists.
    #[cfg(feature = "billing")]
    pub billing_status: Option<OrganizationBillingStatus>,
}

/// Paged response from `GET /root/organizations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationsPage {
    /// Organization rows in this page.
    pub organizations: Vec<RootOrganizationSummary>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// Group bindings and roster counts in `GET /root/organizations/{id}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationOverview {
    /// Reserved Admins group UUID.
    pub admin_group_id: String,
    /// Reserved Members group UUID.
    pub member_group_id: String,
    /// Active roster member count.
    pub active_member_count: u64,
    /// Disabled roster member count.
    pub disabled_member_count: u64,
    /// Active members with sync paused.
    pub sync_paused_member_count: u64,
    /// Unreleased billable-seat assignments.
    pub open_seat_assignment_count: u64,
}

/// Extended billing record in `GET /root/organizations/{id}`.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationBillingDetail {
    /// Common summary fields.
    pub summary: RootOrganizationBillingSummary,
    /// Current paid period start timestamp, if any.
    pub current_period_starts_at: Option<String>,
    /// Provider customer ID, if any.
    pub provider_customer_id: Option<String>,
    /// Provider subscription ID, if any.
    pub provider_subscription_id: Option<String>,
    /// Provider product ID, if any.
    pub provider_product_id: Option<String>,
    /// Provider transaction ID, if any.
    pub provider_transaction_id: Option<String>,
    /// Entitlement ID, if any.
    pub entitlement_id: Option<String>,
    /// Purge start timestamp, if any.
    pub purge_started_at: Option<String>,
    /// Row creation timestamp.
    pub created_at: String,
    /// Row update timestamp.
    pub updated_at: String,
}

/// Stripe synchronization state in `GET /root/organizations/{id}`.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationStripeState {
    /// Stripe customer ID.
    pub customer_id: Option<String>,
    /// Stripe subscription ID.
    pub subscription_id: Option<String>,
    /// Stripe subscription item ID.
    pub subscription_item_id: Option<String>,
    /// Stripe price ID.
    pub price_id: Option<String>,
    /// Last invoice ID.
    pub last_invoice_id: Option<String>,
    /// Desired paid seat capacity.
    pub desired_paid_capacity: u64,
    /// Desired renewal quantity.
    pub desired_renewal_quantity: u64,
    /// Applied paid capacity.
    pub applied_paid_capacity: u64,
    /// Observed Stripe quantity, if synced.
    pub observed_quantity: Option<u64>,
    /// Last sync timestamp.
    pub last_synced_at: Option<String>,
    /// Next retry timestamp.
    pub next_attempt_at: Option<String>,
    /// Attempt count.
    pub attempt_count: u64,
    /// Last error message, if any.
    pub last_error: Option<String>,
}

/// Detailed organization response from `GET /root/organizations/{id}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationDetail {
    /// Summary fields.
    pub organization: RootOrganizationSummary,
    /// Group bindings and roster counts.
    pub overview: RootOrganizationOverview,
    /// Extended billing record, if present.
    #[cfg(feature = "billing")]
    pub billing: Option<RootOrganizationBillingDetail>,
    /// Stripe sync state, if present.
    #[cfg(feature = "billing")]
    pub stripe: Option<RootOrganizationStripeState>,
    /// Up to 50 recent merged billing events.
    #[cfg(feature = "billing")]
    pub history: Vec<OrganizationBillingHistoryEntry>,
}

/// One roster member row from `GET /root/organizations/{id}/identities`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationIdentity {
    /// Identity summary.
    pub identity: RootIdentitySummary,
    /// Organization roster status for this identity.
    pub roster: RootRosterEntry,
}

/// Paged response from `GET /root/organizations/{id}/identities`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationIdentitiesPage {
    /// Roster entries.
    pub identities: Vec<RootOrganizationIdentity>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// One organization row in `GET /root/reports/data-usage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootDataUsageReportEntry {
    /// Organization summary.
    pub organization: RootOrganizationSummary,
    /// Validated data usage breakdown.
    pub data_usage: OrganizationDataUsage,
}

/// Paged response from `GET /root/reports/data-usage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootDataUsageReportPage {
    /// Organization usage rows.
    pub organizations: Vec<RootDataUsageReportEntry>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// Disposition filter for `GET /root/reports/revenuecat-events`.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RootRevenuecatDisposition {
    /// Deliveries matching no organization (`"unmatched"`).
    Unmatched,
    /// Deliveries ignored by the webhook handler (`"ignored"`).
    Ignored,
    /// Both unmatched and ignored (`"both"`).
    Both,
}

#[cfg(feature = "billing")]
impl RootRevenuecatDisposition {
    /// Wire query string value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unmatched => "unmatched",
            Self::Ignored => "ignored",
            Self::Both => "both",
        }
    }
}

/// One stored `RevenueCat` webhook delivery.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootRevenuecatEvent {
    /// Server row ID.
    pub id: String,
    /// `RevenueCat` event ID.
    pub event_id: String,
    /// `RevenueCat` event type.
    pub event_type: String,
    /// Handler disposition outcome.
    pub outcome: String,
    /// `RevenueCat` App User ID.
    pub app_user_id: String,
    /// Resolved organization UUID, if any.
    pub organization_id: Option<String>,
    /// Source organization UUID for `TRANSFER`, if any.
    pub source_organization_id: Option<String>,
    /// Store identifier, if any.
    pub store: Option<String>,
    /// Environment (`sandbox`/`production`), if any.
    pub environment: Option<String>,
    /// Product identifier, if any.
    pub product_id: Option<String>,
    /// Period type, if any.
    pub period_type: Option<String>,
    /// Transaction identifier, if any.
    pub transaction_id: Option<String>,
    /// Original transaction identifier, if any.
    pub original_transaction_id: Option<String>,
    /// Currency code, if any.
    pub currency: Option<String>,
    /// Price in minor units of purchased currency, if any.
    pub price_in_purchased_currency_minor: Option<i64>,
    /// Purchased timestamp, if any.
    pub purchased_at: Option<String>,
    /// Expiration timestamp, if any.
    pub expiration_at: Option<String>,
    /// Provider-reported event timestamp.
    pub event_timestamp: String,
    /// Server ingestion timestamp.
    pub created_at: String,
}

/// Organization-scoped `RevenueCat` event carrying `role` (`"target"` | `"source"`).
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationRevenuecatEvent {
    /// Common event fields.
    pub event: RootRevenuecatEvent,
    /// `"target"` or `"source"`.
    pub role: String,
}

/// Paged response from `GET /root/organizations/{id}/revenuecat-events`.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOrganizationRevenuecatEventsPage {
    /// Events newest first.
    pub events: Vec<RootOrganizationRevenuecatEvent>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// Paged response from `GET /root/reports/revenuecat-events`.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootRevenuecatEventsReportPage {
    /// Events newest first.
    pub events: Vec<RootRevenuecatEvent>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// One recorded operator action from `GET /root/audit-events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootAuditEvent {
    /// Audit row ID.
    pub id: String,
    /// Action identifier (extensible enum).
    pub action: String,
    /// Acting identity user UUID (`None` for API CLI).
    pub actor_user_id: Option<String>,
    /// Acting identity signing key fingerprint (`None` for API CLI).
    pub actor_signing_key_fingerprint: Option<String>,
    /// Normalized query filter string, if any.
    pub filter: Option<String>,
    /// Event timestamp.
    pub occurred_at: String,
    /// Source IP address, if recorded.
    pub source_ip_address: Option<String>,
    /// Target organization UUID, if applicable.
    pub target_organization_id: Option<String>,
    /// Target user UUID, if applicable.
    pub target_user_id: Option<String>,
}

/// Paged response from `GET /root/audit-events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootAuditEventsPage {
    /// Audit rows newest first.
    pub events: Vec<RootAuditEvent>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
    /// Designated operator organization UUID, if configured.
    pub operator_organization_id: Option<String>,
}

/// Query filters for `GET /root/identities`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootIdentitiesQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Signing key fingerprint prefix (`8..=64` lowercase hex).
    pub fingerprint: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Filter to root identities only.
    pub root_only: Option<bool>,
    /// Exact user `UUIDv4` filter.
    pub user_id: Option<String>,
}

/// Query filters for `GET /root/organizations` and `GET /root/reports/data-usage`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootOrganizationsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Search prefix (max 200 chars).
    pub search: Option<String>,
}

/// Query filters for `GET /root/blobs/pending-deletion`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootPendingBlobDeletionsQuery {
    /// Opaque pagination cursor (`1..=512` bytes).
    pub cursor: Option<String>,
    /// Page size (`1..=100`).
    pub limit: Option<u32>,
    /// Optional organization `UUIDv4` filter.
    pub organization_id: Option<String>,
}

/// Query filters for `GET /root/audit-events`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootAuditEventsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Optional subject `UUIDv4` filter.
    pub subject_id: Option<String>,
}

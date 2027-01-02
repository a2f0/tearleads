//! Typed organization billing models (status, history, native eligibility/claim,
//! Stripe checkout/portal/cancel/plan change, and client presentation view).

tearleads_core::closed_names! {
    /// Billing lifecycle status of an organization.
    OrganizationBillingStatus {
        /// Free, on-device only.
        Local => "local",
        /// Free trial active.
        Trialing => "trialing",
        /// Paid subscription active.
        Active => "active",
        /// Lapsed / disabled.
        Disabled => "disabled",
        /// Scheduled deletion in progress.
        Deleting => "deleting",
        /// Purged.
        Purged => "purged",
    }
}

tearleads_core::closed_names! {
    /// Billing purchase system of record.
    OrganizationBillingSubscriptionSource {
        /// App Store / Google Play / `RevenueCat` Test Store.
        Native => "native",
        /// Direct Stripe checkout.
        Stripe => "stripe",
    }
}

tearleads_core::closed_names! {
    /// Native subscription store identifier (`app_store`, `play_store`, `test_store`).
    NativeSubscriptionStore {
        /// Apple App Store.
        AppStore => "app_store",
        /// Google Play Store.
        PlayStore => "play_store",
        /// `RevenueCat` Test Store.
        TestStore => "test_store",
    }
}

tearleads_core::closed_names! {
    /// Canonical fixed-cap sync billing tier ID.
    SyncBillingTierId {
        /// 1 seat.
        Solo => "solo",
        /// Up to 5 seats.
        Team5 => "team_5",
        /// Up to 10 seats.
        Team10 => "team_10",
    }
}

/// Per-organization sync-billing snapshot (`GET /organizations/{id}/billing`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationBilling {
    /// Owning organization UUID.
    pub organization_id: String,
    /// Server-authoritative signed Members-group count.
    pub active_member_count: u64,
    /// Number of assigned sync seats (`== assigned_user_ids.len()`).
    pub assigned_seat_count: u64,
    /// User IDs holding sync seats.
    pub assigned_user_ids: Vec<String>,
    /// Whether the authenticated caller holds a sync seat.
    pub current_user_has_sync_seat: bool,
    /// Current billing lifecycle status.
    pub status: OrganizationBillingStatus,
    /// Trial expiration timestamp, if trialing.
    pub trial_ends_at: Option<String>,
    /// Billing provider (`"revenuecat"` when set).
    pub provider: Option<String>,
    /// Whether a retained Stripe subscription can be cancelled directly.
    pub can_cancel_directly: bool,
    /// Purchase system of record while a subscription binds.
    pub subscription_source: Option<OrganizationBillingSubscriptionSource>,
    /// Current paid period start timestamp, if any.
    pub current_period_starts_at: Option<String>,
    /// Current paid period end timestamp, if any.
    pub current_period_ends_at: Option<String>,
    /// Licensed seat capacity in the current period.
    pub seat_count: u64,
    /// Scheduled pending seat tier effective at renewal, if any.
    pub pending_seat_count: Option<u64>,
    /// Disabled timestamp, if lapsed/disabled.
    pub disabled_at: Option<String>,
    /// Purge eligibility timestamp, if disabled/deleting.
    pub purge_after: Option<String>,
}

/// One durable billing lifecycle/seat/invoice event (`GET /organizations/{id}/billing/history`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationBillingHistoryEntry {
    /// Event identifier.
    pub id: String,
    /// `"lifecycle"` | `"seat"` | `"invoice"`.
    pub category: String,
    /// `"revenuecat"` | `"stripe"` | `"internal"`.
    pub provider: String,
    /// `"sandbox"` | `"production"`, if applicable.
    pub environment: Option<String>,
    /// Provider or internal event type name.
    pub event_type: String,
    /// `"applied"` | `"ignored"`.
    pub outcome: String,
    /// Event timestamp.
    pub occurred_at: String,
    /// Product identifier, if any.
    pub product_id: Option<String>,
    /// Transaction identifier, if any.
    pub transaction_id: Option<String>,
    /// Invoice identifier, if any.
    pub invoice_id: Option<String>,
    /// Subscription identifier, if any.
    pub subscription_id: Option<String>,
    /// Billing reason, if any.
    pub billing_reason: Option<String>,
    /// Seat count snapshot, if any.
    pub seat_count: Option<u64>,
    /// Signed seat count delta, if any.
    pub seat_delta: Option<i64>,
    /// Active seat count, if any.
    pub active_seat_count: Option<u64>,
    /// Stripe price ID, if any.
    pub price_id: Option<String>,
    /// Minor-unit list price amount, if any.
    pub unit_amount: Option<u64>,
    /// ISO currency code, if any.
    pub currency: Option<String>,
    /// Billing interval string, if any.
    pub interval: Option<String>,
    /// Billing interval count, if any.
    pub interval_count: Option<u64>,
    /// Total charged amount in minor units, if any.
    pub total_amount: Option<u64>,
    /// Currency of `total_amount`, if any.
    pub total_currency: Option<String>,
    /// Period start timestamp, if any.
    pub period_starts_at: Option<String>,
    /// Period end timestamp, if any.
    pub period_ends_at: Option<String>,
}

/// Organization billing history response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationBillingHistory {
    /// Organization UUID.
    pub organization_id: String,
    /// Entries ordered newest first.
    pub entries: Vec<OrganizationBillingHistoryEntry>,
}

tearleads_core::closed_names! {
    /// Why a native purchase is ineligible for an organization.
    OrganizationNativePurchaseIneligibilityReason {
        /// Caller is not an organization admin.
        OrganizationAdminRequired => "organization_admin_required",
        /// Native purchase requires a personal organization.
        PersonalOrganizationRequired => "personal_organization_required",
        /// Organization is in a terminal (`deleting`/`purged`) state.
        TerminalOrganization => "terminal_organization",
        /// Conflicting Stripe subscription is bound.
        StripeSubscriptionConflict => "stripe_subscription_conflict",
        /// Conflicting existing subscription is bound.
        ExistingSubscriptionConflict => "existing_subscription_conflict",
        /// Native subscription belongs to a different buyer.
        NativeSubscriptionBuyerMismatch => "native_subscription_buyer_mismatch",
    }
}

/// Point-in-time native store purchase eligibility decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrganizationNativePurchaseEligibility {
    /// Eligible to proceed with native checkout.
    Eligible,
    /// Ineligible for the server-reported reason.
    Ineligible(OrganizationNativePurchaseIneligibilityReason),
}

/// One purchasable Stripe sync plan option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StripeSyncOption {
    /// Canonical tier ID.
    pub tier_id: SyncBillingTierId,
    /// Seat limit (`>= 1`).
    pub seat_limit: u64,
    /// Stripe Price ID.
    pub price_id: String,
    /// Product display name.
    pub product_name: String,
    /// ISO currency code.
    pub currency: String,
    /// Minor-unit amount (nullable if unpriced).
    pub unit_amount: Option<i64>,
    /// Billing interval (nullable for non-recurring).
    pub interval: Option<String>,
    /// Number of intervals per billing period.
    pub interval_count: Option<u64>,
}

/// Inline Stripe checkout intent (`POST /organizations/{id}/billing/stripe/checkout`).
#[derive(Clone, PartialEq, Eq)]
pub struct StripeCheckoutIntent {
    /// Created/resumed Stripe subscription ID.
    pub subscription_id: String,
    /// Payment Element client secret.
    pub client_secret: String,
}

tearleads_core::debug_fields! { StripeCheckoutIntent {
    subscription_id, client_secret: "[REDACTED]"
} }

tearleads_core::closed_names! {
    /// How a Stripe plan change took effect.
    StripePlanChange {
        /// Upgraded and paid immediately.
        Upgraded => "upgraded",
        /// Downgrade scheduled for renewal.
        Scheduled => "scheduled",
        /// Kept current plan, cancelling any scheduled change.
        Kept => "kept",
    }
}

/// Explicit display phase of an organization's billing snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrganizationBillingPhase {
    /// Free on-device only (`status == Local`).
    Local,
    /// Actively in a non-expired free trial.
    Trialing {
        /// Whole days remaining in the trial (ceil, floored at 0).
        days_remaining: Option<u64>,
    },
    /// Active paid subscription within its current period.
    Active,
    /// Inactive, expired trial, lapsed, deleting, or purged.
    Inactive {
        /// Whole days remaining if status is `Trialing` but already expired (`Some(0)`).
        expired_trial_days: Option<u64>,
    },
}

/// Client-side display/gating projection mirroring `resolveOrganizationBillingView`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationBillingView {
    /// Raw billing status.
    pub status: OrganizationBillingStatus,
    /// Evaluated billing phase (`Local`, `Trialing`, `Active`, or `Inactive`).
    pub phase: OrganizationBillingPhase,
    /// Whether the org may sync right now (`organization_can_sync && current_user_has_sync_seat`).
    pub can_sync: bool,
    /// Parsed `trial_ends_at` in epoch ms.
    pub trial_ends_at_ms: Option<i64>,
    /// Parsed `current_period_starts_at` in epoch ms.
    pub current_period_starts_at_ms: Option<i64>,
    /// Parsed `current_period_ends_at` in epoch ms.
    pub current_period_ends_at_ms: Option<i64>,
    /// Licensed seats.
    pub seat_count: u64,
    /// Assigned seats.
    pub assigned_seat_count: u64,
    /// Whether caller has an assigned sync seat.
    pub current_user_has_sync_seat: bool,
    /// Pending renewal seat tier, if scheduled.
    pub pending_seat_count: Option<u64>,
    /// Whether a retained Stripe subscription can be cancelled directly.
    pub can_cancel_directly: bool,
    /// Store of record for the bound subscription, if any.
    pub subscription_source: Option<OrganizationBillingSubscriptionSource>,
}

impl OrganizationBillingView {
    /// Free on-device only (`status == Local`).
    #[must_use]
    pub const fn is_local(&self) -> bool {
        matches!(self.phase, OrganizationBillingPhase::Local)
    }

    /// Actively in a non-expired free trial.
    #[must_use]
    pub const fn is_trialing(&self) -> bool {
        matches!(self.phase, OrganizationBillingPhase::Trialing { .. })
    }

    /// Active paid subscription within its current period.
    #[must_use]
    pub const fn is_active(&self) -> bool {
        matches!(self.phase, OrganizationBillingPhase::Active)
    }

    /// Whole days remaining in the trial (ceil, floored at 0), or `None` unless trialing.
    #[must_use]
    pub const fn trial_days_remaining(&self) -> Option<u64> {
        match self.phase {
            OrganizationBillingPhase::Trialing { days_remaining } => days_remaining,
            OrganizationBillingPhase::Inactive { expired_trial_days } => expired_trial_days,
            OrganizationBillingPhase::Local | OrganizationBillingPhase::Active => None,
        }
    }

    /// The organization is entitled to sync, but this identity lacks an assigned seat.
    #[must_use]
    pub const fn sync_seat_unavailable(&self) -> bool {
        (self.is_active() || self.is_trialing()) && !self.current_user_has_sync_seat
    }

    /// Sync is expected but currently off (`!is_local && !can_sync`).
    #[must_use]
    pub const fn needs_attention(&self) -> bool {
        !self.is_local() && !self.can_sync
    }
}

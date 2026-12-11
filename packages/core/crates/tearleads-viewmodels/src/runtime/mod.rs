//! Headless Rust runtime lifecycle state machines and host profile policy
//! (`SliceId::Runtime`).
//!
//! Zero React, DOM, `web_sys`, or `wasm_bindgen` types: every transition here
//! runs identically across Web/Capacitor/Electrobun WASM and native hosts.

/// Top-level application runtime boot lifecycle state machine.
pub mod app_runtime;
#[cfg(test)]
mod app_runtime_tests;
/// Device-reset gate, root bootstrap, and provisioned pull state machines.
pub mod bootstrap;
/// Server-events connection, container-interest binding, and reconciliation
/// pass state machines.
pub mod connection;
/// Manual dataset seeding state machine.
pub mod seed_runner;
/// System container bootstrap state machine.
pub mod system_bootstrap;
#[cfg(test)]
mod tests;

use crate::ViewModelError;

/// Pane runtime isolation policy declared by a host profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneRuntimePolicy {
    /// Single shared client runtime across panes.
    Shared,
    /// Isolated per-pane client runtimes (demo side-by-side peers).
    Isolated,
}

/// Preferred layout navigation mode declared by a host profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreferredNavigationMode {
    /// Routed mobile/desktop shell.
    Routed,
    /// Windowed multi-pane desktop/demo shell.
    Windowed,
}

/// Declarative feature-flag policy mirroring `AppHostFeatureFlags` in
/// `packages/app/src/host/AppHostProfile.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "mirrors the seven explicit boolean feature flags in AppHostFeatureFlags"
)]
pub struct AppHostFeatureFlags {
    /// Derive an identity key pair automatically on boot when none exists.
    pub auto_generate_identity: bool,
    /// Automatically register the current identity once registerable.
    pub auto_register_identity: bool,
    /// Enable peer-to-peer sharing shortcuts in Explorer (demo).
    pub explorer_peer_sharing: bool,
    /// Expose manual seeding controls outside Developer Mode (demo).
    pub manual_seeding: bool,
    /// Show peer user IDs across split panes (demo).
    pub pane_peer_user_ids: bool,
    /// Prompt for an account name / recovery choice on first launch.
    pub prompt_account_name: bool,
    /// Seed friendly opposite-pane peer identities on boot (demo).
    pub seed_peer_identities: bool,
}

/// Resolved host variant profile returned by [`resolve_app_host_profile`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppHostProfileSpec {
    /// Canonical variant identifier (`"app"`, `"demo"`, or `"screenshot"`).
    pub variant_id: &'static str,
    /// Whether split-pane mode starts enabled by default.
    pub default_split: bool,
    /// Pane runtime isolation policy.
    pub pane_runtime_policy: PaneRuntimePolicy,
    /// Preferred navigation layout when user preference is unset.
    pub preferred_navigation_mode: PreferredNavigationMode,
    /// Whether new windows open maximized by default (`demo`).
    pub windows_maximized: bool,
    /// Product feature flags for this host variant.
    pub features: AppHostFeatureFlags,
}

/// IEEE-754 JavaScript `===` equality on `f64` numbers (`+0.0 == -0.0`, `NaN != NaN`).
#[must_use]
pub(crate) fn same_js_number(left: f64, right: f64) -> bool {
    if left.is_nan() || right.is_nan() {
        return false;
    }
    let left_zero = left.to_bits() == 0_u64 || left.to_bits() == (-0.0_f64).to_bits();
    let right_zero = right.to_bits() == 0_u64 || right.to_bits() == (-0.0_f64).to_bits();
    if left_zero && right_zero {
        return true;
    }
    left.to_bits() == right.to_bits()
}

/// Resolves a host variant identifier (`""` / `"app"`, `"demo"`, `"screenshot"`).
///
/// An empty string resolves to the default `"app"` profile; any unknown
/// non-empty variant returns [`ViewModelError::InvalidArgument`] matching
/// `resolveAppHostProfile` in `packages/app/src/host/AppHostProfile.ts`.
///
/// # Errors
/// Returns [`ViewModelError::InvalidArgument`] for unknown variant strings.
pub fn resolve_app_host_profile(variant: &str) -> Result<AppHostProfileSpec, ViewModelError> {
    match variant {
        "" | "app" => Ok(AppHostProfileSpec {
            variant_id: "app",
            default_split: false,
            pane_runtime_policy: PaneRuntimePolicy::Shared,
            preferred_navigation_mode: PreferredNavigationMode::Routed,
            windows_maximized: false,
            features: AppHostFeatureFlags {
                auto_generate_identity: true,
                auto_register_identity: true,
                explorer_peer_sharing: false,
                manual_seeding: false,
                pane_peer_user_ids: false,
                prompt_account_name: true,
                seed_peer_identities: false,
            },
        }),
        "demo" => Ok(AppHostProfileSpec {
            variant_id: "demo",
            default_split: true,
            pane_runtime_policy: PaneRuntimePolicy::Isolated,
            preferred_navigation_mode: PreferredNavigationMode::Windowed,
            windows_maximized: true,
            features: AppHostFeatureFlags {
                auto_generate_identity: true,
                auto_register_identity: true,
                explorer_peer_sharing: true,
                manual_seeding: true,
                pane_peer_user_ids: true,
                prompt_account_name: false,
                seed_peer_identities: true,
            },
        }),
        "screenshot" => Ok(AppHostProfileSpec {
            variant_id: "screenshot",
            default_split: false,
            pane_runtime_policy: PaneRuntimePolicy::Shared,
            preferred_navigation_mode: PreferredNavigationMode::Routed,
            windows_maximized: false,
            features: AppHostFeatureFlags {
                auto_generate_identity: true,
                auto_register_identity: false,
                explorer_peer_sharing: false,
                manual_seeding: false,
                pane_peer_user_ids: false,
                prompt_account_name: false,
                seed_peer_identities: false,
            },
        }),
        unknown => Err(ViewModelError::InvalidArgument(format!(
            "Unknown app host variant: {unknown}"
        ))),
    }
}

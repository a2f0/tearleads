//! End-to-end Rust tests for commercial `EngineBillingService` Protobuf RPCs
//! and OSS `--no-default-features` `UNIMPLEMENTED` rejection.

use tearleads_proto::v1::ErrorCode;

use crate::tests_proto_dispatch::ProtoHarness;

#[cfg(feature = "billing")]
fn billing_snapshot(
    org_id: &str,
    status: tearleads_proto::engine::billing::v1::OrganizationBillingStatus,
) -> tearleads_proto::engine::billing::v1::OrganizationBillingSnapshot {
    tearleads_proto::engine::billing::v1::OrganizationBillingSnapshot {
        organization_id: org_id.to_owned(),
        active_member_count: 1,
        assigned_seat_count: 1,
        assigned_user_ids: vec!["u-1".to_owned()],
        current_user_has_sync_seat: true,
        status: status.into(),
        seat_count: 1,
        ..Default::default()
    }
}

#[cfg(feature = "billing")]
#[test]
fn proto_billing_service_resolves_view() -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_proto::engine::billing::v1::{
        OrganizationBillingPhaseKind, OrganizationBillingStatus,
        OrganizationBillingSubscriptionSource, ResolveBillingViewRequest,
        ResolveBillingViewResponse,
    };

    let mut h = ProtoHarness::open()?;
    let method = "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView";

    let mut trialing_snap = billing_snapshot("org-1", OrganizationBillingStatus::Trialing);
    trialing_snap.trial_ends_at = Some("2026-04-10T00:00:00.000Z".to_owned());
    let trialing: ResolveBillingViewResponse = h.call(
        method,
        &ResolveBillingViewRequest {
            billing: Some(trialing_snap),
            now_ms: Some(1_775_520_000_000),
        },
    )?;
    assert_eq!(
        trialing.status,
        i32::from(OrganizationBillingStatus::Trialing)
    );
    assert_eq!(
        trialing.phase,
        i32::from(OrganizationBillingPhaseKind::Trialing)
    );
    assert!(trialing.is_trialing && trialing.can_sync);
    assert_eq!(trialing.trial_days_remaining, Some(3));

    let mut active_snap = billing_snapshot("org-2", OrganizationBillingStatus::Active);
    active_snap.active_member_count = 2;
    active_snap.assigned_user_ids = vec!["u-admin".to_owned()];
    active_snap.current_user_has_sync_seat = false;
    active_snap.provider = Some("stripe".to_owned());
    active_snap.can_cancel_directly = true;
    active_snap.subscription_source = OrganizationBillingSubscriptionSource::Stripe.into();
    active_snap.current_period_starts_at = Some("2026-04-01T00:00:00.000Z".to_owned());
    active_snap.current_period_ends_at = Some("2026-05-01T00:00:00.000Z".to_owned());
    active_snap.pending_seat_count = Some(5);
    let active_no_seat: ResolveBillingViewResponse = h.call(
        method,
        &ResolveBillingViewRequest {
            billing: Some(active_snap),
            now_ms: Some(1_775_520_000_000),
        },
    )?;
    assert!(
        active_no_seat.is_active
            && !active_no_seat.can_sync
            && active_no_seat.sync_seat_unavailable
            && active_no_seat.needs_attention
    );
    assert_eq!(active_no_seat.pending_seat_count, Some(5));
    assert_eq!(
        active_no_seat.subscription_source,
        i32::from(OrganizationBillingSubscriptionSource::Stripe)
    );
    Ok(())
}

#[cfg(feature = "billing")]
#[test]
fn proto_billing_service_rejects_invalid_inputs() -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_proto::engine::billing::v1::{
        OrganizationBillingStatus, ResolveBillingViewRequest,
    };

    let mut h = ProtoHarness::open()?;
    let method = "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView";
    h.expect_err(
        method,
        &ResolveBillingViewRequest {
            billing: None,
            now_ms: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    for (bad_status, bad_source) in [
        (OrganizationBillingStatus::Unspecified.into(), 0),
        (99, 0),
        (OrganizationBillingStatus::Active.into(), 99),
    ] {
        let mut snap = billing_snapshot("org-bad", OrganizationBillingStatus::Active);
        snap.status = bad_status;
        snap.subscription_source = bad_source;
        h.expect_err(
            method,
            &ResolveBillingViewRequest {
                billing: Some(snap),
                now_ms: None,
            },
            ErrorCode::InvalidArgument,
        )?;
    }
    Ok(())
}

#[cfg(feature = "billing")]
#[test]
fn proto_billing_service_remote_billing_workflow() -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_proto::engine::billing::v1::{
        BillingWorkflowAction, NativeSubscriptionStoreKind, RemoteBillingWorkflowRequest,
        RemoteBillingWorkflowResponse,
    };
    use tearleads_proto::engine::v1::{
        SyncDeliverHttpResponseRequest, SyncDeliverHttpResponseResponse, SyncHttpHeader,
        sync_workflow_result,
    };

    let mut h = ProtoHarness::open_migrated()?;
    crate::tests_proto_sync_remote::init_authed_sync(&mut h)?;
    let bill_method = "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow";

    h.expect_err(
        bill_method,
        &RemoteBillingWorkflowRequest::default(),
        ErrorCode::InvalidArgument,
    )?;
    let mut bad_checkout = RemoteBillingWorkflowRequest::default();
    bad_checkout.organization_id = "org-b1".to_owned();
    bad_checkout.action = BillingWorkflowAction::CreateStripeCheckout.into();
    bad_checkout.price_id = Some("price_pro".to_owned());
    h.expect_err(bill_method, &bad_checkout, ErrorCode::InvalidArgument)?;

    let mut change_plan = RemoteBillingWorkflowRequest::default();
    change_plan.organization_id = "org-b1".to_owned();
    change_plan.action = BillingWorkflowAction::ChangeStripePlan.into();
    change_plan.price_id = Some("price_pro".to_owned());
    change_plan.current_seat_count = Some(2);
    let started: RemoteBillingWorkflowResponse = h.call(bill_method, &change_plan)?;
    let req_id = crate::tests_proto_sync_remote::find_send_http_request_id(started.status.as_ref())
        .ok_or("expected SendHttp effect for ChangeStripePlan")?;
    let mut deliver = SyncDeliverHttpResponseRequest::default();
    deliver.request_id = req_id;
    deliver.status = 503;
    deliver.headers = vec![SyncHttpHeader {
        name: "content-type".to_owned(),
        value: "application/json".to_owned(),
    }];
    deliver.body = br#"{"error":"stripe_unavailable"}"#.to_vec();
    let done: SyncDeliverHttpResponseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &deliver,
    )?;
    let Some(sync_workflow_result::Result::RemoteWorkflow(wf)) = done
        .status
        .and_then(|s| s.last_workflow_result)
        .and_then(|w| w.result)
    else {
        return Err("expected RemoteWorkflow result".into());
    };
    assert!(wf.ok);
    assert_eq!(wf.operation, "billing");
    assert_eq!(wf.data_json.as_deref(), Some(r#"{"change":null}"#));

    let mut bad_store = RemoteBillingWorkflowRequest::default();
    bad_store.organization_id = "org-b1".to_owned();
    bad_store.action = BillingWorkflowAction::CheckNativeEligibility.into();
    bad_store.store = NativeSubscriptionStoreKind::Unspecified.into();
    h.expect_err(bill_method, &bad_store, ErrorCode::InvalidArgument)?;
    Ok(())
}

#[cfg(feature = "billing")]
#[test]
fn proto_billing_service_remote_root_billing_admin() -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_proto::engine::billing::v1::{
        RemoteRootBillingAdminRequest, RemoteRootBillingAdminResponse, RootBillingAdminOperation,
        RootRevenuecatDispositionFilter,
    };
    use tearleads_proto::engine::v1::sync_workflow_result;

    let mut h = ProtoHarness::open_migrated()?;
    crate::tests_proto_sync_remote::init_authed_sync(&mut h)?;
    let root_bill_method =
        "tearleads.engine.billing.v1.EngineBillingService/RemoteRootBillingAdmin";

    let mut denied_req = RemoteRootBillingAdminRequest::default();
    denied_req.is_root = false;
    denied_req.operation = RootBillingAdminOperation::ListRevenuecatEventsReport.into();
    denied_req.disposition = RootRevenuecatDispositionFilter::Unmatched.into();
    let denied: RemoteRootBillingAdminResponse = h.call(root_bill_method, &denied_req)?;
    let Some(sync_workflow_result::Result::RemoteWorkflow(denied_wf)) = denied
        .status
        .and_then(|s| s.last_workflow_result)
        .and_then(|w| w.result)
    else {
        return Err("expected denied RemoteWorkflow result".into());
    };
    assert!(!denied_wf.ok);
    assert_eq!(denied_wf.status, Some(403));
    assert_eq!(denied_wf.operation, "listRevenuecatEventsReport");
    assert_eq!(
        denied_wf.error_code.as_deref(),
        Some("root_access_required")
    );
    Ok(())
}

#[cfg(not(feature = "billing"))]
#[test]
fn proto_billing_service_unimplemented_in_oss_build() -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::{Value, json};
    use tearleads_proto::engine::v1::GetVersionRequest;

    let mut h = ProtoHarness::open_migrated()?;
    for method in [
        "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteRootBillingAdmin",
    ] {
        h.expect_err(method, &GetVersionRequest {}, ErrorCode::Unimplemented)?;
    }

    // OSS `RemoteRootAdmin` only carries OSS operations (1..=16); out-of-range
    // operation ordinals are rejected as `InvalidArgument`.
    let mut bad_root = tearleads_proto::engine::v1::RemoteRootAdminRequest::default();
    bad_root.is_root = true;
    bad_root.operation = 17;
    h.expect_err(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin",
        &bad_root,
        ErrorCode::InvalidArgument,
    )?;

    for (method, params) in [
        (
            "remoteOrgWorkflow",
            json!({
                "operation": "billing",
                "organizationId": "org-b1",
                "action": "getStatus",
            }),
        ),
        (
            "remoteOrgWorkflow",
            json!({
                "operation": "createOrganization",
                "userId": "u-1",
                "organizationId": "org-1",
                "rootContainerId": "ctr-1",
                "requestBody": {},
                "nativeSubscriptionRestore": true,
            }),
        ),
        (
            "remoteOrgWorkflow",
            json!({
                "operation": "createOrganization",
                "finalizeReplacement": true,
                "nativeSubscriptionRestore": true,
                "userId": "u-1",
                "organizationId": "org-1",
            }),
        ),
        (
            "remoteOrgWorkflow",
            json!({
                "operation": "provisionOrganization",
                "userId": "u-1",
                "nativeSubscriptionRestore": true,
            }),
        ),
    ] {
        let req = serde_json::to_vec(&json!({ "method": method, "params": params }))?;
        let resp: Value = serde_json::from_slice(
            &crate::commands::dispatch_engine_command_with_state(&h.host, &mut h.state, &req),
        )?;
        assert_eq!(resp["ok"], false);
        assert_eq!(resp["code"], "invalid_params");
    }

    for (op, finalize) in [
        (
            tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::ProvisionOrganization,
            false,
        ),
        (
            tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::CreateOrganization,
            true,
        ),
    ] {
        let mut restore_req = tearleads_proto::engine::v1::RemoteOrgWorkflowRequest::default();
        restore_req.set_operation(op);
        restore_req.user_id = Some("u-1".to_owned());
        restore_req.organization_id = Some("org-1".to_owned());
        restore_req.finalize_replacement = finalize;
        restore_req.native_subscription_restore = true;
        h.expect_err(
            "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
            &restore_req,
            ErrorCode::InvalidArgument,
        )?;
    }
    Ok(())
}

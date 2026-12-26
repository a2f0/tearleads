//! Continuity dataset seeding command (`tearleads seed [--roster] [--accept-terms]`).

use std::path::Path;
use std::time::Duration;

use tearleads_client::ports::ClockPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::calendar_resolve::format_utc_iso_date;
use tearleads_engine::seed::documents::{
    ContinuityFolder, SELF_CONTACT_LOCAL_ID_PREFIX, continuity_folders,
};
use tearleads_engine::seed::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online_with_progress,
};
use tearleads_engine::seed::spec::{LoadedContinuityAssets, load_continuity_assets};
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::{
    MemberAdditionsReport, MemberAdditionsScope, apply_online_member_additions,
};
use crate::cmd_seed_report::{SeedRunSummary, report_seed_summary};
use crate::cmd_seed_roster::{load_roster_recipient_checkpoints, prepare_roster_state};
use crate::cmd_seed_v9::{SeedV9Params, apply_online_v9_enhancements};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, resolve_api_origin, resolve_credential,
};
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::resolve_personal_account;
use crate::trace::{Tracer, TracingHttpPort};

/// `tearleads seed [--roster] [--accept-terms] [--dataset-dir <dir>]`.
///
/// Imports the pinned Continuity dataset into the signed-in personal root,
/// creating Contacts, documents, attachments, and folders idempotently. With
/// `--roster`, also provisions derived member accounts, groups, folder group
/// grants, and collaborative member edits.
///
/// # Errors
/// Returns [`CliError`] on missing dataset, invalid credentials, non-personal
/// `--org`, declined legal terms, or sync/API failure.
pub(crate) fn run_seed<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    roster: bool,
    accept_terms: bool,
    dataset_dir: Option<&Path>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let mut asset_source = FsSeedAssetSource::discover(dataset_dir)?;
    let assets = tracer.span("load Continuity dataset", || {
        load_continuity_assets(&mut asset_source).map_err(CliError::from)
    })?;
    if global.key_stdin && !io.stdin_is_terminal() {
        tracer.event("waiting for recovery key on stdin");
    } else if !global.key_stdin {
        tracer.event(&format!(
            "loading saved identity from {}",
            env.key_store.label()
        ));
    }
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let now_ms = env.clock.now_ms();
    let now_iso = env.clock.now_iso();
    let reference_date = format_utc_iso_date(now_ms);
    let folders_spec = continuity_folders(&assets.spec, &reference_date)?;
    let root_docs_total = usize::from(assets.spec.owner.is_some())
        + assets.spec.contacts.len()
        + assets.spec.notes.len()
        + assets.spec.files.len()
        + assets
            .spec
            .trash
            .as_ref()
            .map_or(0, |t| t.notes.len() + t.files.len());

    let mut store = tracer.span("open local store", || {
        open_sync_account_store(env, global, &cred)
    })?;
    let http_factory = &env.http_factory;
    let target = global.target;
    let requested_org = global.org.as_deref();

    let run_res = with_factory_session(
        http_factory,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng, inner_io| {
            let mut account = resolve_personal_account(
                &mut store,
                client,
                rng,
                auth,
                &cred.derived,
                requested_org,
                "seed",
                &now_iso,
                tracer,
            )?;
            let params = SeedSessionParams {
                target,
                api_origin: &api_origin,
                derived: &cred.derived,
                roster,
                accept_terms,
                now_iso: &now_iso,
                reference_date: &reference_date,
                assets: &assets,
                folders_spec: &folders_spec,
            };
            run_seed_session_steps(
                &mut store,
                client,
                rng,
                &auth.session,
                http_factory,
                &mut account,
                &params,
                &mut asset_source,
                root_docs_total,
                tracer,
                inner_io,
            )
        },
    );
    store.close_now();
    let summary = run_res?;
    report_seed_summary(global, &summary, io)
}

#[allow(clippy::too_many_arguments)]
fn run_seed_session_steps<F: HttpPortFactory, I: CliIo>(
    store: &mut tearleads_host::account_store::NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<
        '_,
        TracingHttpPort<F::Port>,
        NativeClock,
    >,
    rng: &mut tearleads_host::clock_rng::NativeRng,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    http_factory: &F,
    account: &mut crate::sync_transfer::PersonalAccountContext,
    params: &SeedSessionParams<'_>,
    asset_source: &mut FsSeedAssetSource,
    root_docs_total: usize,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<SeedRunSummary, CliError> {
    let report = execute_online_seed(
        store,
        client,
        rng,
        auth_session,
        http_factory,
        account,
        params,
        asset_source,
        tracer,
        inner_io,
    )?;
    let v9 = apply_online_v9_enhancements(
        store,
        client,
        rng,
        account,
        &report,
        http_factory,
        &SeedV9Params {
            target: params.target,
            api_origin: params.api_origin,
            derived: params.derived,
            roster: params.roster,
            accept_terms: params.accept_terms,
            now_iso: params.now_iso,
            reference_date: params.reference_date,
            assets: params.assets,
            folders_spec: params.folders_spec,
        },
        asset_source,
        tracer,
        inner_io,
    )?;
    let additions = maybe_apply_member_additions(
        store,
        client,
        rng,
        account,
        &report,
        http_factory,
        params,
        tracer,
        inner_io,
    )?;
    Ok(SeedRunSummary {
        report,
        v9,
        additions,
        root_docs_total,
    })
}

struct SeedSessionParams<'a> {
    target: tearleads_host::targets::TargetName,
    api_origin: &'a str,
    derived: &'a crate::io_ctx::DerivedIdentity,
    roster: bool,
    accept_terms: bool,
    now_iso: &'a str,
    reference_date: &'a str,
    assets: &'a LoadedContinuityAssets,
    folders_spec: &'a [ContinuityFolder],
}

#[allow(clippy::too_many_arguments)]
fn execute_online_seed<F: HttpPortFactory, I: CliIo>(
    store: &mut tearleads_host::account_store::NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<
        '_,
        TracingHttpPort<F::Port>,
        NativeClock,
    >,
    rng: &mut tearleads_host::clock_rng::NativeRng,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    http_factory: &F,
    account: &mut crate::sync_transfer::PersonalAccountContext,
    params: &SeedSessionParams<'_>,
    asset_source: &mut FsSeedAssetSource,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<SeedContinuityOnlineReport, CliError> {
    let root_projection = account
        .container_projections
        .get(&account.root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified personal root projection.".to_owned())
        })?;

    let admin_clock = NativeClock;
    let raw_admin_http = http_factory.create(params.api_origin)?;
    let mut admin_http = TracingHttpPort::new(raw_admin_http, params.api_origin, tracer.clone());
    let mut admin_client = AdminHttpClient::new(params.api_origin, &mut admin_http, &admin_clock)?;
    let wait_tracer = tracer.clone();
    admin_client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });
    admin_client.set_session(auth_session.clone())?;

    // Defense in depth: CliSyncSession::bootstrap already requires a valid
    // device chain and complete key epochs, and this fails fast before any
    // `--roster` mutations if epoch 1 is ever missing.
    let epoch1_user_encryption_secret_key = account
        .sync
        .own_epoch1_encryption_secret_key
        .clone()
        .ok_or_else(|| {
            CliError::Seed(SeedError::InvalidSpec(
                "online seeding requires the enrolled epoch-1 ML-KEM-1024 user encryption secret key for Contacts"
                    .to_owned(),
            ))
        })?;

    let prepared_roster = if params.roster {
        Some(prepare_roster_state(
            store,
            client,
            &mut admin_client,
            account,
            params.derived,
            params.api_origin,
            params.now_iso,
            tracer,
        )?)
    } else {
        None
    };

    let known_keks = account.sync.executor.known_container_keks().clone();
    let existing_grants = prepared_roster
        .as_ref()
        .map(|r| r.existing_grants.clone())
        .unwrap_or_default();

    let mut held_citations = std::mem::take(&mut account.sync.held_citations);
    let trust_scope = account
        .sync
        .executor
        .trust_scope_for_org(Some(&account.author.organization_id));
    let owner_self_local_id = format!(
        "{SELF_CONTACT_LOCAL_ID_PREFIX}{}",
        params.derived.signing_fingerprint
    );
    let owner_enc_pub_b64 = encode_canonical_base64(&params.derived.keys.encapsulation_public_key);
    let online_input = SeedContinuityOnlineInput {
        organization_id: &account.author.organization_id,
        root_id: &account.root_id,
        root_projection,
        signing_private_key: &params.derived.keys.signing_secret_key,
        epoch1_user_encryption_secret_key: epoch1_user_encryption_secret_key.as_slice(),
        mutation_ctx: crate::online_sync_keys::mutation_context_for_scope(
            &account.sync.executor,
            &trust_scope,
            params.now_iso,
        ),
        container_projections: account.container_projections.clone(),
        known_keks,
        existing_grants,
        reference_date: Some(params.reference_date),
        owner_self_contact_local_id: Some(&owner_self_local_id),
        owner_encapsulation_public_key_b64: Some(&owner_enc_pub_b64),
    };

    let seed_res = invoke_seed_online_engine(
        store,
        client,
        &mut admin_client,
        admin_clock,
        rng,
        asset_source,
        &mut held_citations,
        online_input,
        prepared_roster.as_ref(),
        account,
        params,
        http_factory,
        tracer,
        inner_io,
    );
    drop(trust_scope);
    account.sync.held_citations = held_citations;
    seed_res
}

#[allow(clippy::too_many_arguments)]
fn invoke_seed_online_engine<F: HttpPortFactory, I: CliIo>(
    store: &mut tearleads_host::account_store::NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<
        '_,
        TracingHttpPort<F::Port>,
        NativeClock,
    >,
    admin_client: &mut AdminHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    admin_clock: NativeClock,
    rng: &mut tearleads_host::clock_rng::NativeRng,
    asset_source: &mut FsSeedAssetSource,
    held_citations: &mut tearleads_engine::sync::projections_wire::HeldProjectionCitations,
    online_input: SeedContinuityOnlineInput<'_>,
    prepared_roster: Option<&crate::cmd_seed_roster::PreparedRosterState>,
    account: &crate::sync_transfer::PersonalAccountContext,
    params: &SeedSessionParams<'_>,
    http_factory: &F,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<SeedContinuityOnlineReport, CliError> {
    let crypto = PureRustBulkCrypto;
    let mut registrar = CliMemberRegistrar::new(
        http_factory,
        params.target,
        params.api_origin,
        params.accept_terms,
        tracer,
        inner_io,
    );
    let seed_result = tracer.span("seed Continuity dataset", || {
        let (db, blobs) = store.split_mut();
        let mut on_progress = |message: &str| tracer.event(message);
        if let Some(prepared) = prepared_roster {
            let mut roster_ctx = prepared.as_context(
                &account.author.organization_id,
                params.api_origin,
                account,
                params.derived,
                load_roster_recipient_checkpoints(db, &account.author.organization_id)?,
                params.now_iso,
            );
            seed_continuity_online_with_progress(
                db,
                blobs,
                client,
                &crypto,
                rng,
                &admin_clock,
                asset_source,
                held_citations,
                online_input,
                Some((admin_client, &mut registrar, &mut roster_ctx)),
                &mut on_progress,
            )
        } else {
            seed_continuity_online_with_progress(
                db,
                blobs,
                client,
                &crypto,
                rng,
                &admin_clock,
                asset_source,
                held_citations,
                online_input,
                None::<(
                    &mut AdminHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
                    &mut CliMemberRegistrar<'_, F, I>,
                    &mut tearleads_engine::seed::roster::RosterProvisioningContext<'_>,
                )>,
                &mut on_progress,
            )
        }
    });
    match seed_result {
        Ok(r) => Ok(r),
        Err(err) => {
            if let Some(deferred) = registrar.take_deferred_error() {
                return Err(deferred);
            }
            Err(CliError::from(err))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn maybe_apply_member_additions<F: HttpPortFactory, I: CliIo>(
    store: &mut tearleads_host::account_store::NativeAccountStore,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<
        '_,
        TracingHttpPort<F::Port>,
        NativeClock,
    >,
    rng: &mut tearleads_host::clock_rng::NativeRng,
    account: &mut crate::sync_transfer::PersonalAccountContext,
    report: &SeedContinuityOnlineReport,
    http_factory: &F,
    params: &SeedSessionParams<'_>,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<MemberAdditionsReport, CliError> {
    if !params.roster {
        return Ok(MemberAdditionsReport::default());
    }
    let member_user_ids_by_contact_id: StringMap<String> = report
        .roster
        .as_ref()
        .map(|r| {
            StringMap::from_pairs(
                r.registered_members
                    .iter()
                    .map(|(cid, m)| (cid.clone(), m.user_id.clone())),
            )
        })
        .unwrap_or_default();
    let additions_scope = MemberAdditionsScope {
        target: params.target,
        api_origin: params.api_origin,
        owner_user_id: &account.author.signer_user_id,
        owner_signing_fp: &params.derived.signing_fingerprint,
        owner_org_id: &account.author.organization_id,
        owner_root_id: &account.root_id,
        owner_signing_sk: &params.derived.keys.signing_secret_key,
        dataset_sha256: &params.assets.dataset_sha256,
        reference_date: params.reference_date,
        owner_contact_id: params.assets.spec.owner.as_ref().map(|o| o.id.as_str()),
        member_user_ids_by_contact_id: &member_user_ids_by_contact_id,
    };
    tracer.span("apply member additions", || {
        apply_online_member_additions(
            store,
            client,
            rng,
            &mut account.sync,
            account.own_peer_id,
            http_factory,
            &additions_scope,
            params.folders_spec,
            params.now_iso,
            tracer,
            inner_io,
        )
    })
}

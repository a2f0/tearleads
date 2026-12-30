//! Continuity dataset seeding command (`tearleads seed [--roster] [--accept-terms]`).

use std::path::Path;
use std::time::Duration;

use tearleads_client::ports::ClockPort;
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::calendar_resolve::format_utc_iso_date;
use tearleads_engine::seed::documents::{
    ContinuityFolder, SELF_CONTACT_LOCAL_ID_PREFIX, continuity_folders,
};
use tearleads_engine::seed::runner::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use tearleads_engine::seed::spec::{LoadedContinuityAssets, load_continuity_assets};
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::{
    MemberAdditionsReport, MemberAdditionsScope, apply_online_member_additions,
};
use crate::cmd_seed_delegated_grants::maybe_apply_delegated_admin_grants;
use crate::cmd_seed_report::{SeedRunSummary, report_seed_summary};
use crate::cmd_seed_roster::{invoke_seed_online_engine, prepare_roster_state};
use crate::cmd_seed_v9::{SeedV9Params, apply_online_v9_enhancements};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, resolve_api_origin, resolve_credential,
};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::with_factory_session;
use crate::sync_transfer::resolve_personal_account;
use crate::trace::{Tracer, TracingHttpPort};

/// `tearleads seed [--roster] [--accept-terms] [--dataset-dir <dir>]`.
///
/// Imports Continuity into the signed-in personal root, optionally provisioning
/// roster members, groups, co-admins, grants, and collaborative member edits.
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

pub(crate) struct OnlineSeedOutput {
    pub(crate) report: SeedContinuityOnlineReport,
    pub(crate) pre_existing_grants: Vec<OrgContainerGrantRow>,
    pub(crate) org_metadata_container_id: Option<String>,
    pub(crate) roster_profile_container_id: Option<String>,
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
    let mut online = execute_online_seed(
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
    if params.roster {
        let org_id = account.author.organization_id.clone();
        sync_principal_and_unwrap(
            &mut account.sync,
            store.db_mut(),
            client,
            &org_id,
            "organization",
            &org_id,
            params.now_iso,
        )?;
    }
    let v9 = apply_online_v9_enhancements(
        store,
        client,
        rng,
        account,
        &online.report,
        http_factory,
        &params.as_v9(),
        asset_source,
        tracer,
        inner_io,
    )?;
    if params.roster {
        maybe_apply_delegated_admin_grants(
            store,
            client,
            account,
            &mut online,
            http_factory,
            params,
            tracer,
            inner_io,
        )?;
    }
    let additions = maybe_apply_member_additions(
        store,
        client,
        rng,
        account,
        &online.report,
        http_factory,
        params,
        tracer,
        inner_io,
    )?;
    Ok(SeedRunSummary {
        report: online.report,
        v9,
        additions,
        root_docs_total,
    })
}

pub(crate) struct SeedSessionParams<'a> {
    pub(crate) target: tearleads_host::targets::TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) derived: &'a crate::io_ctx::DerivedIdentity,
    pub(crate) roster: bool,
    pub(crate) accept_terms: bool,
    pub(crate) now_iso: &'a str,
    pub(crate) reference_date: &'a str,
    pub(crate) assets: &'a LoadedContinuityAssets,
    pub(crate) folders_spec: &'a [ContinuityFolder],
}

impl<'a> SeedSessionParams<'a> {
    fn as_v9(&self) -> SeedV9Params<'a> {
        SeedV9Params {
            target: self.target,
            api_origin: self.api_origin,
            derived: self.derived,
            roster: self.roster,
            accept_terms: self.accept_terms,
            now_iso: self.now_iso,
            reference_date: self.reference_date,
            assets: self.assets,
            folders_spec: self.folders_spec,
        }
    }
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
) -> Result<OnlineSeedOutput, CliError> {
    let (root_projection, epoch1_user_encryption_secret_key) = require_online_seed_keys(account)?;
    let admin_clock = NativeClock;
    let raw_admin_http = http_factory.create(params.api_origin)?;
    let mut admin_http = TracingHttpPort::new(raw_admin_http, params.api_origin, tracer.clone());
    let mut admin_client = new_seed_admin_client(
        params.api_origin,
        &mut admin_http,
        &admin_clock,
        auth_session,
        tracer,
    )?;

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
    let (pre_existing_grants, org_metadata_container_id, roster_profile_container_id) =
        prepared_roster.as_ref().map_or_else(
            || (Vec::new(), None, None),
            |r| {
                (
                    r.existing_grants.clone(),
                    Some(r.group_meta_container_id.clone()),
                    Some(r.roster_profile_container_id.clone()),
                )
            },
        );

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
        existing_grants: pre_existing_grants.clone(),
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
    let report = seed_res?;
    Ok(OnlineSeedOutput {
        report,
        pre_existing_grants,
        org_metadata_container_id,
        roster_profile_container_id,
    })
}

fn require_online_seed_keys(
    account: &crate::sync_transfer::PersonalAccountContext,
) -> Result<(serde_json::Value, zeroize::Zeroizing<Vec<u8>>), CliError> {
    let root_projection = account
        .container_projections
        .get(&account.root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified personal root projection.".to_owned())
        })?;
    let epoch1 = account
        .sync
        .own_epoch1_encryption_secret_key
        .clone()
        .ok_or_else(|| {
            CliError::Seed(SeedError::InvalidSpec(
                "online seeding requires the enrolled epoch-1 ML-KEM-1024 user encryption secret key for Contacts"
                    .to_owned(),
            ))
        })?;
    Ok((root_projection, epoch1))
}

pub(crate) fn new_seed_admin_client_with_manifest<
    'a,
    H: tearleads_client::ports::HttpPort + ?Sized,
>(
    api_origin: &'a str,
    admin_http: &'a mut H,
    admin_clock: &'a NativeClock,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    tracer: &Tracer,
    manifest: Option<tearleads_core::transparency::TransparencyTrustManifest>,
) -> Result<AdminHttpClient<'a, H, NativeClock>, CliError> {
    let mut admin_client = AdminHttpClient::new(api_origin, admin_http, admin_clock)?;
    admin_client.set_transparency_manifest(manifest);
    let wait_tracer = tracer.clone();
    admin_client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });
    admin_client.set_session(auth_session.clone())?;
    Ok(admin_client)
}

pub(crate) fn new_seed_admin_client<'a, H: tearleads_client::ports::HttpPort + ?Sized>(
    api_origin: &'a str,
    admin_http: &'a mut H,
    admin_clock: &'a NativeClock,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    tracer: &Tracer,
) -> Result<AdminHttpClient<'a, H, NativeClock>, CliError> {
    new_seed_admin_client_with_manifest(
        api_origin,
        admin_http,
        admin_clock,
        auth_session,
        tracer,
        crate::io_ctx::load_env_transparency_manifest()?,
    )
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
    let admin_user_ids: Vec<String> = params
        .assets
        .spec
        .admins
        .iter()
        .filter_map(|cid| member_user_ids_by_contact_id.get(cid).cloned())
        .collect();
    let scope = MemberAdditionsScope {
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
        admin_user_ids: &admin_user_ids,
    };
    tracer.span("apply member additions", || {
        apply_online_member_additions(
            store,
            client,
            rng,
            &mut account.sync,
            account.own_peer_id,
            http_factory,
            &scope,
            params.folders_spec,
            params.now_iso,
            tracer,
            inner_io,
        )
    })
}

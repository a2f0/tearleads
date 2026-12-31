//! Continuity dataset seeding command (`tearleads seed [--roster] [--accept-terms]`).

use std::path::Path;

use tearleads_client::ports::ClockPort;
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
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
    MemberAdditionsReport, MemberAdditionsScope, OwnerAdditionsSession,
    apply_online_member_additions,
};
use crate::cmd_seed_delegated_grants::{OwnerDelegatedContext, maybe_apply_delegated_admin_grants};
use crate::cmd_seed_report::{SeedRunSummary, report_seed_summary};
use crate::cmd_seed_roster::{
    PrepareRosterParams, SeedOnlineEngineClients, SeedOnlineEngineRun, invoke_seed_online_engine,
    prepare_roster_state,
};
use crate::cmd_seed_v9::{SeedV9Params, V9EnhancementClients, apply_online_v9_enhancements};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, resolve_api_origin, resolve_credential,
};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::online_sync_policy::{retry_on_stale_user, with_seed_admin_client};
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::with_factory_session;
use crate::sync_transfer::{
    ResolvePersonalAccountParams, refresh_stale_seed_user, resolve_personal_account,
};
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
                ResolvePersonalAccountParams::new(
                    auth,
                    &cred.derived,
                    requested_org,
                    "seed",
                    &now_iso,
                ),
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
            let mut runtime = SeedSessionRuntime {
                store: &mut store,
                client,
                rng,
                account: &mut account,
                http_factory,
                params: &params,
                tracer,
                io: inner_io,
            };
            run_seed_session_steps(
                &mut runtime,
                &auth.session,
                &mut asset_source,
                root_docs_total,
            )
        },
    );
    store.close_now();
    let summary = run_res?;
    report_seed_summary(global, &summary, io)
}

struct SeedSessionRuntime<'a, 'b, F: HttpPortFactory, I: CliIo> {
    store: &'a mut tearleads_host::account_store::NativeAccountStore,
    client: &'a mut tearleads_engine::sync::http::SyncHttpClient<
        'b,
        TracingHttpPort<F::Port>,
        NativeClock,
    >,
    rng: &'a mut tearleads_host::clock_rng::NativeRng,
    account: &'a mut crate::sync_transfer::PersonalAccountContext,
    http_factory: &'a F,
    params: &'a SeedSessionParams<'a>,
    tracer: &'a Tracer,
    io: &'a mut I,
}

pub(crate) struct OnlineSeedOutput {
    pub(crate) report: SeedContinuityOnlineReport,
    pub(crate) pre_existing_grants: Vec<OrgContainerGrantRow>,
    pub(crate) org_metadata_container_id: Option<String>,
    pub(crate) roster_profile_container_id: Option<String>,
}

fn run_seed_session_steps<F: HttpPortFactory, I: CliIo>(
    rt: &mut SeedSessionRuntime<'_, '_, F, I>,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    asset_source: &mut FsSeedAssetSource,
    root_docs_total: usize,
) -> Result<SeedRunSummary, CliError> {
    let mut online = execute_online_seed(rt, auth_session, asset_source)?;
    if rt.params.roster {
        let org_id = rt.account.author.organization_id.clone();
        sync_principal_and_unwrap(
            &mut rt.account.sync,
            rt.store.db_mut(),
            rt.client,
            &org_id,
            "organization",
            &org_id,
            rt.params.now_iso,
        )?;
    }
    let mut v9_clients = V9EnhancementClients {
        store: rt.store,
        client: rt.client,
        rng: rt.rng,
        account: rt.account,
        asset_source,
    };
    let v9 = apply_online_v9_enhancements(
        &mut v9_clients,
        &online.report,
        rt.http_factory,
        &rt.params.as_v9(),
        rt.tracer,
        rt.io,
    )?;
    if rt.params.roster {
        maybe_apply_delegated_admin_grants(
            &mut OwnerDelegatedContext {
                store: rt.store,
                client: rt.client,
                account: rt.account,
            },
            &mut online,
            rt.http_factory,
            rt.params,
            rt.tracer,
            rt.io,
        )?;
    }
    let additions = maybe_apply_member_additions(rt, &online.report)?;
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

fn execute_online_seed<F: HttpPortFactory, I: CliIo>(
    rt: &mut SeedSessionRuntime<'_, '_, F, I>,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    asset_source: &mut FsSeedAssetSource,
) -> Result<OnlineSeedOutput, CliError> {
    let params = rt.params;
    let tracer = rt.tracer;
    let http_factory = rt.http_factory;
    with_seed_admin_client(
        http_factory,
        params.api_origin,
        auth_session,
        tracer,
        |admin_client| {
            let owner_self_local_id = format!(
                "{SELF_CONTACT_LOCAL_ID_PREFIX}{}",
                params.derived.signing_fingerprint
            );
            let owner_enc_pub_b64 =
                encode_canonical_base64(&params.derived.keys.encapsulation_public_key);
            let mut state = (&mut *rt.store, &mut *rt.client, &mut *rt.account);
            retry_on_stale_user(
                &mut state,
                |(store, client, account)| {
                    run_online_seed_attempt(
                        &mut SeedOnlineEngineClients {
                            store,
                            client,
                            admin_client,
                            rng: rt.rng,
                            asset_source,
                        },
                        account,
                        params,
                        http_factory,
                        (&owner_self_local_id, &owner_enc_pub_b64),
                        tracer,
                        rt.io,
                    )
                },
                |(store, client, account), stale_uid, _| {
                    tracer.event(&format!(
                        "refreshing stale device state for user {stale_uid} and retrying seed"
                    ));
                    refresh_stale_seed_user(
                        store,
                        client,
                        account,
                        params.derived,
                        stale_uid,
                        params.roster,
                        params.now_iso,
                    )
                },
            )
        },
    )
}

fn run_online_seed_attempt<F: HttpPortFactory, I: CliIo>(
    clients: &mut SeedOnlineEngineClients<'_, '_, '_, F>,
    account: &mut crate::sync_transfer::PersonalAccountContext,
    params: &SeedSessionParams<'_>,
    http_factory: &F,
    owner_self: (&str, &str),
    tracer: &Tracer,
    io: &mut I,
) -> Result<OnlineSeedOutput, CliError> {
    let (root_projection, epoch1_sk) = account.require_online_seed_keys()?;
    let prepared_roster = params
        .roster
        .then(|| {
            prepare_roster_state(
                clients.store,
                clients.client,
                clients.admin_client,
                account,
                PrepareRosterParams {
                    derived: params.derived,
                    api_origin: params.api_origin,
                    now_iso: params.now_iso,
                },
                tracer,
            )
        })
        .transpose()?;
    let (pre_existing_grants, org_metadata_container_id, roster_profile_container_id) =
        extract_roster_containers(prepared_roster.as_ref());
    let mut held_citations = std::mem::take(&mut account.sync.held_citations);
    let trust_scope = account
        .sync
        .executor
        .trust_scope_for_org(Some(&account.author.organization_id));
    let online_input = build_online_seed_input(
        account,
        params,
        crate::online_sync_keys::mutation_context_for_scope(
            &account.sync.executor,
            &trust_scope,
            params.now_iso,
        ),
        root_projection,
        epoch1_sk.as_slice(),
        &pre_existing_grants,
        owner_self,
    );
    let seed_res = invoke_seed_online_engine(
        clients,
        &mut held_citations,
        online_input,
        &SeedOnlineEngineRun {
            prepared_roster: prepared_roster.as_ref(),
            account,
            params,
            http_factory,
            tracer,
        },
        io,
    );
    drop(trust_scope);
    account.sync.held_citations = held_citations;
    Ok(OnlineSeedOutput {
        report: seed_res?,
        pre_existing_grants,
        org_metadata_container_id,
        roster_profile_container_id,
    })
}

fn extract_roster_containers(
    prepared: Option<&crate::cmd_seed_roster::PreparedRosterState>,
) -> (Vec<OrgContainerGrantRow>, Option<String>, Option<String>) {
    prepared.map_or_else(
        || (Vec::new(), None, None),
        |r| {
            (
                r.existing_grants.clone(),
                Some(r.group_meta_container_id.clone()),
                Some(r.roster_profile_container_id.clone()),
            )
        },
    )
}

fn build_online_seed_input<'a>(
    account: &'a crate::sync_transfer::PersonalAccountContext,
    params: &'a SeedSessionParams<'_>,
    mutation_ctx: tearleads_engine::sync::mutations::ContainerMutationContext<'a>,
    root_projection: serde_json::Value,
    epoch1_sk: &'a [u8],
    existing_grants: &[OrgContainerGrantRow],
    owner_self: (&'a str, &'a str),
) -> SeedContinuityOnlineInput<'a> {
    SeedContinuityOnlineInput {
        organization_id: &account.author.organization_id,
        root_id: &account.root_id,
        root_projection,
        signing_private_key: &params.derived.keys.signing_secret_key,
        epoch1_user_encryption_secret_key: epoch1_sk,
        mutation_ctx,
        container_projections: account.container_projections.clone(),
        known_keks: account.sync.executor.known_container_keks().clone(),
        existing_grants: existing_grants.to_vec(),
        reference_date: Some(params.reference_date),
        owner_self_contact_local_id: Some(owner_self.0),
        owner_encapsulation_public_key_b64: Some(owner_self.1),
    }
}

fn maybe_apply_member_additions<F: HttpPortFactory, I: CliIo>(
    rt: &mut SeedSessionRuntime<'_, '_, F, I>,
    report: &SeedContinuityOnlineReport,
) -> Result<MemberAdditionsReport, CliError> {
    let params = rt.params;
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
        owner_user_id: &rt.account.author.signer_user_id,
        owner_signing_fp: &params.derived.signing_fingerprint,
        owner_org_id: &rt.account.author.organization_id,
        owner_root_id: &rt.account.root_id,
        owner_signing_sk: &params.derived.keys.signing_secret_key,
        dataset_sha256: &params.assets.dataset_sha256,
        reference_date: params.reference_date,
        owner_contact_id: params.assets.spec.owner.as_ref().map(|o| o.id.as_str()),
        member_user_ids_by_contact_id: &member_user_ids_by_contact_id,
        admin_user_ids: &admin_user_ids,
    };
    let mut owner = OwnerAdditionsSession {
        store: rt.store,
        client: rt.client,
        rng: rt.rng,
        sync: &mut rt.account.sync,
        own_peer_id: rt.account.own_peer_id,
    };
    rt.tracer.span("apply member additions", || {
        apply_online_member_additions(
            &mut owner,
            rt.http_factory,
            &scope,
            params.folders_spec,
            params.now_iso,
            rt.tracer,
            rt.io,
        )
    })
}

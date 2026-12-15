//! Continuity dataset seeding command (`tearleads seed [--roster] [--accept-terms]`).

use std::path::Path;
use std::time::Duration;

use tearleads_client::ports::ClockPort;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::calendar_resolve::format_utc_iso_date;
use tearleads_engine::seed::documents::{ContinuityFolder, continuity_folders};
use tearleads_engine::seed::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online_with_progress,
};
use tearleads_engine::seed::spec::load_continuity_assets;
use tearleads_engine::sync::mutations::ContainerMutationContext;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::{
    MemberAdditionsReport, MemberAdditionsScope, apply_online_member_additions,
};
use crate::cmd_seed_roster::prepare_roster_state;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, printable, resolve_api_origin,
    resolve_credential,
};
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{api_label, plural, resolve_personal_account};
use crate::sync_transfer_folders::{
    caller_unwrap_keys_from_sync, group_policy_refs_from_sync, user_encryption_targets_from_sync,
};
use crate::trace::{Tracer, TracingHttpPort};

struct SeedRunSummary {
    report: SeedContinuityOnlineReport,
    additions: MemberAdditionsReport,
    root_docs_total: usize,
}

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
    let root_docs_total =
        assets.spec.contacts.len() + assets.spec.notes.len() + assets.spec.files.len();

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
                dataset_sha256: &assets.dataset_sha256,
                folders_spec: &folders_spec,
            };
            let report = execute_online_seed(
                &mut store,
                client,
                rng,
                &auth.session,
                http_factory,
                &mut account,
                &params,
                &mut asset_source,
                tracer,
                inner_io,
            )?;
            let additions = maybe_apply_member_additions(
                &mut store,
                client,
                &mut account,
                http_factory,
                &params,
                tracer,
                inner_io,
            )?;
            Ok(SeedRunSummary {
                report,
                additions,
                root_docs_total,
            })
        },
    );
    store.close_now();
    let summary = run_res?;
    report_seed_summary(global, &summary, io)
}

struct SeedSessionParams<'a> {
    target: tearleads_host::targets::TargetName,
    api_origin: &'a str,
    derived: &'a crate::io_ctx::DerivedIdentity,
    roster: bool,
    accept_terms: bool,
    now_iso: &'a str,
    reference_date: &'a str,
    dataset_sha256: &'a str,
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

    // Defense in depth: SyncKeyContext::bootstrap already requires a valid
    // device chain and complete key epochs, and this fails fast before any
    // `--roster` mutations if epoch 1 is ever missing.
    let epoch1_user_encryption_secret_key = account
        .keys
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

    let caller_keys = caller_unwrap_keys_from_sync(&account.keys);
    let user_targets = user_encryption_targets_from_sync(&account.keys);
    let group_policies = group_policy_refs_from_sync(&account.keys);
    let known_keks = account.keys.flat_container_keks();
    let existing_grants = prepared_roster
        .as_ref()
        .map(|r| r.existing_grants.clone())
        .unwrap_or_default();

    let online_input = SeedContinuityOnlineInput {
        organization_id: &account.author.organization_id,
        root_id: &account.root_id,
        root_projection,
        signing_private_key: &params.derived.keys.signing_secret_key,
        epoch1_user_encryption_secret_key: epoch1_user_encryption_secret_key.as_slice(),
        mutation_ctx: ContainerMutationContext {
            author: &account.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &group_policies,
            signer_public_keys: &account.keys.writer_public_keys,
            now_iso: params.now_iso,
        },
        container_projections: account.container_projections.clone(),
        known_keks,
        existing_grants,
        reference_date: Some(params.reference_date),
    };

    let mut held_citations = std::mem::take(&mut account.keys.held_citations);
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
    account.keys.held_citations = held_citations;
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
    account: &mut crate::sync_transfer::PersonalAccountContext,
    http_factory: &F,
    params: &SeedSessionParams<'_>,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<MemberAdditionsReport, CliError> {
    if !params.roster {
        return Ok(MemberAdditionsReport::default());
    }
    let additions_scope = MemberAdditionsScope {
        target: params.target,
        api_origin: params.api_origin,
        owner_user_id: &account.author.signer_user_id,
        owner_signing_fp: &params.derived.signing_fingerprint,
        owner_org_id: &account.author.organization_id,
        owner_root_id: &account.root_id,
        owner_signing_sk: &params.derived.keys.signing_secret_key,
        dataset_sha256: params.dataset_sha256,
    };
    tracer.span("apply member additions", || {
        apply_online_member_additions(
            store,
            client,
            &mut account.keys,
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

fn report_seed_summary<I: CliIo>(
    global: &GlobalOptions,
    summary: &SeedRunSummary,
    io: &mut I,
) -> Result<(), CliError> {
    let purged = summary.report.documents_skipped_purged;
    let synced = summary
        .root_docs_total
        .saturating_sub(summary.report.root_documents_skipped_purged);
    let purged_note = if purged > 0 {
        format!(" Skipped {purged} permanently deleted.")
    } else {
        String::new()
    };
    io.write_stdout_line(&printable(&format!(
        "Synced {synced} Continuity documents to your {} account.{purged_note}",
        api_label(global)
    )))?;

    if let Some(ref roster) = summary.report.roster {
        io.write_stdout_line(&printable(&format!(
            "Seeded {} roster members in {}.",
            roster.members,
            plural(roster.groups, "group", None)
        )))?;
    }

    let seeded_folders = summary.report.folders_created + summary.report.folders_existing;
    if seeded_folders > 0 {
        let mut parts = vec![plural(summary.report.folder_notes_seeded, "note", None)];
        if summary.report.folder_files_seeded > 0 {
            parts.push(plural(summary.report.folder_files_seeded, "file", None));
        }
        if summary.report.folder_calendars_seeded > 0 {
            parts.push(plural(
                summary.report.folder_calendars_seeded,
                "calendar",
                None,
            ));
        }
        if summary.report.roster.is_some() {
            parts.push(plural(
                summary.report.grants_created,
                "new group grant",
                None,
            ));
            parts.push(plural(
                summary.additions.note_additions,
                "new member line",
                None,
            ));
            parts.push(plural(
                summary.additions.file_edits,
                "new member edit",
                None,
            ));
        }
        let joined = match parts.as_slice() {
            [] => String::new(),
            [only] => only.clone(),
            [init @ .., last] => format!("{}, and {last}", init.join(", ")),
        };
        io.write_stdout_line(&printable(&format!(
            "Seeded {} with {joined}.",
            plural(seeded_folders, "folder", None)
        )))?;
    }
    if summary.additions.moved_docs > 0 {
        io.write_stdout_line(&printable(&format!(
            "Skipped member additions for {} moved out of the seeded folder; only that folder is shared.",
            plural(summary.additions.moved_docs, "document", None)
        )))?;
    }
    if summary.report.folders_left > 0 {
        io.write_stdout_line(&printable(&format!(
            "Left {} you moved out of the root unchanged.",
            plural(summary.report.folders_left, "seeded folder", None)
        )))?;
    }
    Ok(())
}

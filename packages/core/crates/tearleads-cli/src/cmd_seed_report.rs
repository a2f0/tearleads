//! Human-readable stdout summary printer for `tearleads seed`.

use tearleads_engine::seed::runner::SeedContinuityOnlineReport;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::MemberAdditionsReport;
use crate::cmd_seed_v9::SeedV9Report;
use crate::error::CliError;
use crate::io_ctx::{CliIo, printable};
use crate::sync_transfer::{api_label, plural};

pub(crate) struct SeedRunSummary {
    pub(crate) report: SeedContinuityOnlineReport,
    pub(crate) v9: SeedV9Report,
    pub(crate) additions: MemberAdditionsReport,
    pub(crate) root_docs_total: usize,
}

pub(crate) fn report_seed_summary<I: CliIo>(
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
        let admin_note = if roster.admins_promoted > 0 {
            format!(
                " ({} promoted to admin)",
                plural(roster.admins_promoted, "member", None)
            )
        } else {
            String::new()
        };
        io.write_stdout_line(&printable(&format!(
            "Seeded {} roster members in {}{admin_note}.",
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
                summary.report.user_grants_created,
                "new user grant",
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
    if let Some(v9_line) = format_v9_enhancements_line(&summary.v9) {
        io.write_stdout_line(&printable(&v9_line))?;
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

fn format_v9_enhancements_line(v9: &SeedV9Report) -> Option<String> {
    if v9.links_created == 0
        && v9.primary_docs_set == 0
        && v9.external_share_folders == 0
        && v9.external_share_grants == 0
    {
        return None;
    }
    let mut parts = Vec::new();
    if v9.links_created > 0 {
        parts.push(plural(v9.links_created, "document link", None));
    }
    if v9.primary_docs_set > 0 {
        parts.push(plural(v9.primary_docs_set, "primary document", None));
    }
    if v9.external_share_folders > 0 || v9.external_share_grants > 0 {
        parts.push(format!(
            "{} ({})",
            plural(
                v9.external_share_folders,
                "new external shared folder",
                None
            ),
            plural(v9.external_share_grants, "new grant", None)
        ));
    }
    Some(format!("Applied v9 enhancements: {}.", parts.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_v9_enhancements_line_omits_noop_reruns_and_formats_new_changes() {
        assert_eq!(format_v9_enhancements_line(&SeedV9Report::default()), None);
        let with_changes = SeedV9Report {
            links_created: 1,
            primary_docs_set: 2,
            external_share_folders: 1,
            external_share_grants: 1,
        };
        assert_eq!(
            format_v9_enhancements_line(&with_changes).as_deref(),
            Some(
                "Applied v9 enhancements: 1 document link, 2 primary documents, 1 new external shared folder (1 new grant)."
            )
        );
    }
}

//! Whether a group of the organization has the name that a new one is to get.
//!
//! Only signed names count. The server makes the list that the user sees, and could leave a
//! group out of it.

use tearleads_client::persistence::search::fold_case;
use tearleads_client::ports::{BulkCryptoPort, StoragePort};

use super::group_commit::DirectoryGroups;
use super::group_metadata::open_group_name;
use super::group_names::ContainerKeys;
use super::policy_history_directory::GroupRole;
use super::policy_snapshot::load_cached_group_policy;
use crate::sync::SyncError;

/// The letters that East Asian input methods write in full width, and how far they are from
/// the usual ones.
const FULL_WIDTH: core::ops::RangeInclusive<char> = '\u{ff01}'..='\u{ff5e}';
const FULL_WIDTH_OFFSET: u32 = 0xfee0;

fn in_usual_width(c: char) -> char {
    let usual = u32::from(c).checked_sub(FULL_WIDTH_OFFSET);
    let usual = usual.filter(|_| FULL_WIDTH.contains(&c));
    usual.and_then(char::from_u32).unwrap_or(c)
}

/// What two names have in common that differ only in upper and lower case, in spaces, in how
/// accents are composed, or in the width of the letters.
fn name_key(name: &str) -> String {
    let mut key = String::with_capacity(name.len());
    for word in name.split_whitespace() {
        if !key.is_empty() {
            key.push(' ');
        }
        key.extend(word.chars().map(in_usual_width));
    }
    fold_case(&key)
}

/// Whether `name` is the name of a group in `directory`, or too close to one to tell the two
/// apart. `keys` are those of the container that seals the names. A name that they do not
/// open is not counted, as nobody can read it.
///
/// # Errors
/// Returns [`SyncError`] if a group of the directory is not in the cache.
pub fn is_group_name_in_use<S, C>(
    storage: &mut S,
    crypto: &C,
    directory: &DirectoryGroups,
    name: &str,
    keys: &ContainerKeys,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let wanted = name_key(name);
    if ["admins", "members"].contains(&wanted.as_str()) {
        return Ok(true);
    }
    for (group_id, policy) in &directory.policies {
        if [&directory.admin_group_id, &directory.member_group_id].contains(&group_id) {
            continue;
        }
        let summary = load_cached_group_policy(storage, group_id, &policy.state_hash)?;
        let organization_id = &directory.organization_id;
        let open = |_: &str| Ok(keys.clone());
        let signed = open_group_name(crypto, &summary, organization_id, GroupRole::Custom, open);
        if signed.is_ok_and(|signed| name_key(&signed) == wanted) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::name_key;

    #[test]
    fn names_that_look_the_same_are_the_same() {
        for (one, other) in [
            ("Family Care", " family   CARE "),
            ("Caf\u{e9}", "cafe\u{301}"),
            ("Team", "\u{ff34}\u{ff45}\u{ff41}\u{ff4d}"),
            ("Team A", "Team\u{3000}A"),
        ] {
            assert_eq!(name_key(one), name_key(other), "{one} and {other}");
        }
    }

    #[test]
    fn other_names_stay_apart() {
        for (one, other) in [
            ("Andr\u{e9}", "Andre"),
            ("Team A", "TeamA"),
            ("Team", "Teams"),
            // Known limits: the table for these forms would make the download larger.
            ("Office", "O\u{fb03}ce"),
            ("Team IV", "Team \u{2163}"),
        ] {
            assert_ne!(name_key(one), name_key(other), "{one} and {other}");
        }
    }
}

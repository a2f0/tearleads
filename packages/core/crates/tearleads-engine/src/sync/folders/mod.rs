/// Whether a folder has the current key of every group it is shared with.
pub(crate) mod folder_group_keys;
pub mod folder_key_currency;
/// Explicit JSON parsing boundary for folder key currency, target, and share views.
pub(crate) mod folder_key_parse;
#[cfg(test)]
mod folder_key_parse_tests;

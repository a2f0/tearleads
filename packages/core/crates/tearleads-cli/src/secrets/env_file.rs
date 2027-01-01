//! `.env` filename classification, parser, left-out line counter, and
//! shell/app-compatible line serializer (`envFile.ts`, `envFileName.ts`, and
//! `envFileText.ts` parity).

/// One parsed `.env` variable assignment.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct EnvVariable {
    /// POSIX environment variable name (`[A-Za-z_][A-Za-z0-9_]*`).
    pub(crate) key: String,
    /// Unquoted variable value.
    pub(crate) value: String,
}

tearleads_core::debug_fields! { EnvVariable { key, value: "[REDACTED]" } }

/// Counts of non-empty `.env` lines dropped when converting to rows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct EnvLinesLeftOut {
    /// Lines beginning with `#`.
    pub(crate) comments: usize,
    /// Non-comment non-empty lines that are not valid `NAME=value` assignments.
    pub(crate) other: usize,
}

/// Result of serializing one `.env` variable to a single line.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum EnvFileLine {
    /// Valid single `.env` assignment line (without trailing newline).
    Line(String),
    /// Human-readable reason the variable cannot be written safely.
    Problem(String),
}

impl std::fmt::Debug for EnvFileLine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Line(_) => f.write_str("Line([REDACTED])"),
            Self::Problem(reason) => f.debug_tuple("Problem").field(reason).finish(),
        }
    }
}

/// Returns `true` when `name` matches the app's `.env` filename convention:
/// `.env`, `.env.<anything>`, `<prefix>.env`, or `<prefix>.env.<slug>`.
#[must_use]
pub(crate) fn is_env_file_name(name: &str) -> bool {
    let normalized = name.trim().to_ascii_lowercase();
    if normalized.as_bytes().ends_with(b".env") || normalized.starts_with(".env.") {
        return true;
    }
    if let Some((_, suffix)) = normalized.rsplit_once(".env.") {
        return !suffix.is_empty()
            && suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'));
    }
    false
}

/// Returns `true` iff `value` matches `^[A-Za-z_][A-Za-z0-9_]*$`.
#[must_use]
pub(crate) fn is_valid_env_var_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn unquote_env_value(value: &str) -> String {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2
        && let (Some(&first), Some(&last)) = (bytes.first(), bytes.last())
        && ((first == b'"' && last == b'"') || (first == b'\'' && last == b'\''))
    {
        return trimmed
            .get(1..trimmed.len() - 1)
            .unwrap_or_default()
            .to_owned();
    }
    trimmed.to_owned()
}

/// Parses `.env` text into ordered `EnvVariable` rows matching `parseEnvFileText`.
#[must_use]
pub(crate) fn parse_env_file_text(text: &str) -> Vec<EnvVariable> {
    let mut vars = Vec::new();
    for raw_line in text.split('\n') {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let assignment = trimmed
            .strip_prefix("export ")
            .map_or(trimmed, str::trim_start);
        let Some((raw_key, raw_val)) = assignment.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if !is_valid_env_var_name(key) {
            continue;
        }
        vars.push(EnvVariable {
            key: key.to_owned(),
            value: unquote_env_value(raw_val),
        });
    }
    vars
}

/// Counts comment lines and other non-assignment lines dropped by [`parse_env_file_text`].
#[must_use]
pub(crate) fn env_lines_left_out(text: &str) -> EnvLinesLeftOut {
    let mut non_empty = 0_usize;
    let mut comments = 0_usize;
    for raw_line in text.split('\n') {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        non_empty += 1;
        if trimmed.starts_with('#') {
            comments += 1;
        }
    }
    let parsed = parse_env_file_text(text).len();
    EnvLinesLeftOut {
        comments,
        other: non_empty.saturating_sub(comments).saturating_sub(parsed),
    }
}

fn is_bare_env_value(value: &str) -> bool {
    value.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'_' | b'@' | b'%' | b'+' | b'=' | b':' | b',' | b'.' | b'/' | b'-'
            )
    })
}

/// Serializes one `(key, value)` pair as a `.env` line compatible with both
/// POSIX shell `source` and [`parse_env_file_text`], matching `envFileLine`.
#[must_use]
pub(crate) fn format_env_file_line(key: &str, value: &str) -> EnvFileLine {
    if !is_valid_env_var_name(key) {
        let problem = if key.is_empty() {
            "a variable has a value but no name".to_owned()
        } else {
            let quoted = serde_json::to_string(key).unwrap_or_else(|_| format!("{key:?}"));
            format!("{quoted} is not a variable name")
        };
        return EnvFileLine::Problem(problem);
    }
    if value.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0)) {
        return EnvFileLine::Problem(format!("the value of {key} spans lines or holds a NUL"));
    }
    if is_bare_env_value(value) {
        return EnvFileLine::Line(format!("{key}={value}"));
    }
    if !value.contains('\'') {
        return EnvFileLine::Line(format!("{key}='{value}'"));
    }
    if !value
        .bytes()
        .any(|b| matches!(b, b'"' | b'$' | b'`' | b'\\'))
    {
        return EnvFileLine::Line(format!("{key}=\"{value}\""));
    }
    EnvFileLine::Problem(format!(
        "the value of {key} holds a ' and also one of \" $ ` \\, which no .env line quotes alike for a shell and the app"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_output_names_a_variable_without_its_value() {
        let shown = format!("{:?}", parse_env_file_text("API_KEY=secret-1\n"));
        assert!(shown.contains("API_KEY"), "{shown}");
        assert!(!shown.contains("secret-1"), "{shown}");

        let line = format!("{:?}", format_env_file_line("API_KEY", "secret-1"));
        assert_eq!(line, "Line([REDACTED])");
    }
}

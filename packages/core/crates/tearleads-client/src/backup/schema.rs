//! SQLite DDL tokenizer and single-statement `CREATE TABLE` / `CREATE INDEX`
//! validator for local backup restores.

use super::BackupError;

/// Kind of SQLite DDL statement allowed in a backup schema chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackupCreateKind {
    /// `CREATE TABLE [IF NOT EXISTS] <name> (...)`.
    Table,
    /// `CREATE [UNIQUE] INDEX [IF NOT EXISTS] <name> ON <tableName> (...)`.
    Index,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlToken {
    value: String,
    quoted: bool,
}

const INVALID_SCHEMA_MSG: &str = "Backup schema must contain only its declared CREATE statement.";

fn invalid_schema<T>() -> Result<T, BackupError> {
    Err(BackupError::invalid(INVALID_SCHEMA_MSG))
}

fn read_quoted_token(
    sql: &str,
    start: usize,
    quote: char,
) -> Result<(SqlToken, usize), BackupError> {
    let end_quote = if quote == '[' { ']' } else { quote };
    let mut value = String::new();
    let rest = sql.get(start + quote.len_utf8()..).unwrap_or("");
    let mut chars = rest.char_indices().peekable();
    while let Some((rel, ch)) = chars.next() {
        if ch != end_quote {
            value.push(ch);
        } else if quote != '[' && chars.peek().is_some_and(|&(_, next)| next == end_quote) {
            value.push(end_quote);
            let _ = chars.next();
        } else {
            let end = start + quote.len_utf8() + rel + ch.len_utf8();
            return Ok((
                SqlToken {
                    value,
                    quoted: true,
                },
                end,
            ));
        }
    }
    invalid_schema()
}

/// Matches SQLite's own lexer (`sqlite3Isspace`): ASCII whitespace only.
/// Non-ASCII characters like U+FEFF (BOM), U+0085 (NEL), or U+00A0 (NBSP) are
/// NOT whitespace in SQLite and therefore must not be silently skipped.
fn is_sqlite_whitespace(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0c' | '\x0b')
}

fn skip_whitespace_or_comment(sql: &str, offset: usize) -> Result<Option<usize>, BackupError> {
    let rest = sql.get(offset..).unwrap_or("");
    if let Some(ch) = rest.chars().next()
        && is_sqlite_whitespace(ch)
    {
        return Ok(Some(offset + ch.len_utf8()));
    }
    if rest.starts_with("--") {
        let after = rest.get(2..).unwrap_or("");
        return Ok(Some(match after.find('\n') {
            Some(pos) => offset + 2 + pos + 1,
            None => sql.len(),
        }));
    }
    if rest.starts_with("/*") {
        let after = rest.get(2..).unwrap_or("");
        let Some(pos) = after.find("*/") else {
            return invalid_schema();
        };
        return Ok(Some(offset + 2 + pos + 2));
    }
    Ok(None)
}

/// Matches SQLite's unquoted identifier/keyword characters: ASCII
/// alphanumeric, `_`, `$`, and non-ASCII UTF-8 scalars (excluding BOM/NBSP/NEL
/// control/format whitespace that would diverge from SQLite tokenization).
fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || ch == '_'
        || ch == '$'
        || (!ch.is_ascii() && !ch.is_whitespace() && !ch.is_control() && ch != '\u{feff}')
}

fn schema_tokens(sql: &str) -> Result<Vec<SqlToken>, BackupError> {
    if sql.contains('\0') {
        return invalid_schema();
    }
    let mut tokens = Vec::new();
    let mut offset = 0;
    while offset < sql.len() {
        if let Some(skipped) = skip_whitespace_or_comment(sql, offset)? {
            offset = skipped;
            continue;
        }
        let rest = sql.get(offset..).unwrap_or("");
        let Some(ch) = rest.chars().next() else {
            break;
        };
        if matches!(ch, '\'' | '"' | '`' | '[') {
            let (token, end) = read_quoted_token(sql, offset, ch)?;
            tokens.push(token);
            offset = end;
        } else if is_word_char(ch) {
            let word_len = rest
                .char_indices()
                .find(|&(_, next)| !is_word_char(next))
                .map_or(rest.len(), |(idx, _)| idx);
            let word = rest.get(..word_len).unwrap_or("");
            tokens.push(SqlToken {
                value: word.to_owned(),
                quoted: false,
            });
            offset += word_len;
        } else {
            tokens.push(SqlToken {
                value: ch.to_string(),
                quoted: false,
            });
            offset += ch.len_utf8();
        }
    }
    Ok(tokens)
}

fn is_symbol(token: &SqlToken, symbol: &str) -> bool {
    !token.quoted && token.value == symbol
}

fn declared_table_columns(tokens: &[SqlToken]) -> Result<Vec<String>, BackupError> {
    let mut columns = Vec::new();
    let mut depth: usize = 1;
    let mut starts_column = true;
    for token in tokens {
        if is_symbol(token, ")") {
            depth -= 1;
            if depth == 0 {
                return Ok(columns);
            }
        } else if is_symbol(token, "(") {
            depth += 1;
        }
        if starts_column
            && (token.quoted
                || !matches!(
                    token.value.to_ascii_uppercase().as_str(),
                    "CONSTRAINT" | "PRIMARY" | "UNIQUE" | "CHECK" | "FOREIGN"
                ))
        {
            columns.push(token.value.clone());
        }
        starts_column = depth == 1 && is_symbol(token, ",");
    }
    invalid_schema()
}

/// Validates a single SQLite `CREATE TABLE` or `CREATE [UNIQUE] INDEX`
/// statement against its declared name and (for indexes) target table.
///
/// For `CREATE TABLE`, also returns the declared column names extracted from
/// the top-level column definition list.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if `sql` contains NUL bytes, unterminated
/// quotes/comments, multiple statements, or does not match the declared DDL
/// header.
pub fn validate_create_statement(
    kind: BackupCreateKind,
    name: &str,
    sql: &str,
    table_name: Option<&str>,
) -> Result<Vec<String>, BackupError> {
    let mut tokens = schema_tokens(sql)?;
    if tokens.last().is_some_and(|token| is_symbol(token, ";")) {
        let _ = tokens.pop();
    }
    if tokens.iter().any(|token| is_symbol(token, ";")) {
        return invalid_schema();
    }

    let mut offset = 0;
    let consume = |offset: &mut usize, keyword: &str| -> bool {
        let Some(token) = tokens.get(*offset) else {
            return false;
        };
        if token.quoted || !token.value.eq_ignore_ascii_case(keyword) {
            return false;
        }
        *offset += 1;
        true
    };
    let require_keyword = |offset: &mut usize, keyword: &str| -> Result<(), BackupError> {
        if consume(offset, keyword) {
            Ok(())
        } else {
            invalid_schema()
        }
    };
    let require_name = |offset: &mut usize, expected: &str| -> Result<(), BackupError> {
        if tokens
            .get(*offset)
            .is_some_and(|token| token.value == expected)
        {
            *offset += 1;
            Ok(())
        } else {
            invalid_schema()
        }
    };

    require_keyword(&mut offset, "CREATE")?;
    if kind == BackupCreateKind::Index {
        let _ = consume(&mut offset, "UNIQUE");
    }
    require_keyword(
        &mut offset,
        match kind {
            BackupCreateKind::Table => "TABLE",
            BackupCreateKind::Index => "INDEX",
        },
    )?;
    if consume(&mut offset, "IF") {
        require_keyword(&mut offset, "NOT")?;
        require_keyword(&mut offset, "EXISTS")?;
    }
    require_name(&mut offset, name)?;
    if let Some(target_table) = table_name {
        require_keyword(&mut offset, "ON")?;
        require_name(&mut offset, target_table)?;
    }
    require_keyword(&mut offset, "(")?;

    let body = tokens.get(offset..).unwrap_or(&[]);
    match kind {
        BackupCreateKind::Table => declared_table_columns(body),
        BackupCreateKind::Index => Ok(Vec::new()),
    }
}

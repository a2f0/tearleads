//! Generates `zeroize::Zeroize`, `zeroize::ZeroizeOnDrop`, and `Drop`
//! implementations for Protobuf messages carrying `[(tearleads.core.v1.zeroize) = true]`.
//!
//! Keep supported field kinds and error wording in sync with
//! `packages/core/scripts/protocGenTearleadsGuards.ts` (`validateZeroizeAnnotations`).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::Path;

use protox::prost_reflect::{
    DescriptorPool, ExtensionDescriptor, FieldDescriptor, Kind, MessageDescriptor,
};

const ZEROIZE_OPTION_NAME: &str = "tearleads.core.v1.zeroize";

struct OneofZeroizeGroup {
    field_ident: String,
    enum_path: String,
    total_arms: usize,
    variants: Vec<String>,
}

pub(crate) fn append_zeroize_impls(
    pool: &DescriptorPool,
    compiled_file_names: &BTreeSet<String>,
    out_dir: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let zeroize_ext = pool
        .get_extension_by_name(ZEROIZE_OPTION_NAME)
        .ok_or_else(|| format!("missing Protobuf field option {ZEROIZE_OPTION_NAME}"))?;

    let mut zeroizable_messages = BTreeSet::new();
    for file in pool.files() {
        if compiled_file_names.contains(file.name()) {
            for message in file.messages() {
                collect_zeroizable_message_names(&message, &zeroize_ext, &mut zeroizable_messages);
            }
        }
    }

    let mut per_package: BTreeMap<String, String> = BTreeMap::new();
    for file in pool.files() {
        if !compiled_file_names.contains(file.name()) {
            continue;
        }
        let package = file.package_name();
        let buf = per_package.entry(package.to_owned()).or_default();
        for message in file.messages() {
            collect_message_zeroize(&message, &zeroize_ext, &zeroizable_messages, &[], buf)?;
        }
    }

    // Safe to append because `prost_build::Config::compile_fds` rewrites each
    // `OUT_DIR/<package>.rs` file whenever its prost-generated content differs
    // from what is on disk (including after our previous append).
    for (package, generated) in per_package {
        if generated.is_empty() {
            continue;
        }
        let target = out_dir.join(format!("{package}.rs"));
        let mut file = OpenOptions::new().append(true).open(&target)?;
        file.write_all(generated.as_bytes())?;
    }

    Ok(())
}

fn has_zeroize_option(field: &FieldDescriptor, ext: &ExtensionDescriptor) -> bool {
    field.options().get_extension(ext).as_bool() == Some(true)
}

fn is_zeroizable_scalar(kind: &Kind) -> bool {
    matches!(kind, Kind::String | Kind::Bytes)
}

fn collect_zeroizable_message_names(
    message: &MessageDescriptor,
    ext: &ExtensionDescriptor,
    out: &mut BTreeSet<String>,
) {
    if message.is_map_entry() {
        return;
    }
    if message
        .fields()
        .any(|field| has_zeroize_option(&field, ext))
    {
        out.insert(message.full_name().to_owned());
    }
    for child in message.child_messages() {
        collect_zeroizable_message_names(&child, ext, out);
    }
}

fn record_oneof_zeroize_arm(
    message: &MessageDescriptor,
    field: &FieldDescriptor,
    oneof_name: &str,
    total_arms: usize,
    message_mod_path: &str,
    oneof_arms: &mut BTreeMap<usize, OneofZeroizeGroup>,
) -> Result<(), Box<dyn std::error::Error>> {
    let oneof_index = message
        .oneofs()
        .position(|candidate| candidate.name() == oneof_name)
        .ok_or_else(|| format!("missing oneof {oneof_name} on {}", message.full_name()))?;
    let entry = oneof_arms
        .entry(oneof_index)
        .or_insert_with(|| OneofZeroizeGroup {
            field_ident: to_snake(oneof_name),
            enum_path: format!("{message_mod_path}::{}", to_upper_camel(oneof_name)),
            total_arms,
            variants: Vec::new(),
        });
    entry.variants.push(to_upper_camel(field.name()));
    Ok(())
}

fn collect_annotated_field_zeroize(
    message: &MessageDescriptor,
    field: &FieldDescriptor,
    message_mod_path: &str,
    stmts: &mut Vec<String>,
    oneof_arms: &mut BTreeMap<usize, OneofZeroizeGroup>,
) -> Result<(), Box<dyn std::error::Error>> {
    if field.is_map() {
        let Some(entry_msg) = field.kind().as_message().cloned() else {
            return Err(format!(
                "map field {} missing synthetic map entry descriptor",
                field.full_name()
            )
            .into());
        };
        let val_kind = entry_msg.map_entry_value_field().kind();
        if !is_zeroizable_scalar(&val_kind) {
            return Err(format!(
                "Option {ZEROIZE_OPTION_NAME} on map field {} requires string or bytes values",
                field.full_name()
            )
            .into());
        }
        let ident = to_snake(field.name());
        stmts.push(format!(
            "        for value in self.{ident}.values_mut() {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
        ));
        return Ok(());
    }

    if let Some(oneof) = field.containing_oneof()
        && !oneof.is_synthetic()
    {
        if !is_zeroizable_scalar(&field.kind()) {
            return Err(format!(
                "Option {ZEROIZE_OPTION_NAME} is only supported on string or bytes oneof arms ({})",
                field.full_name()
            )
            .into());
        }
        return record_oneof_zeroize_arm(
            message,
            field,
            oneof.name(),
            oneof.fields().len(),
            message_mod_path,
            oneof_arms,
        );
    }

    if !is_zeroizable_scalar(&field.kind()) {
        return Err(format!(
            "Option {ZEROIZE_OPTION_NAME} is only supported on string, bytes, or map<K, string|bytes> fields ({})",
            field.full_name()
        )
        .into());
    }

    let ident = to_snake(field.name());
    if field.is_list() {
        stmts.push(format!(
            "        for value in &mut self.{ident} {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
        ));
    } else if field.supports_presence() {
        stmts.push(format!(
            "        if let ::core::option::Option::Some(value) = &mut self.{ident} {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
        ));
    } else {
        stmts.push(format!(
            "        ::zeroize::Zeroize::zeroize(&mut self.{ident});"
        ));
    }
    Ok(())
}

/// Cascades explicit `.zeroize()` into message-typed fields whose target type
/// also implements `Zeroize`, so calling `msg.zeroize()` on a live message does
/// not leave nested secrets intact (e.g., `SendHttpEffect.headers`,
/// `DeriveIdentityKeyPairsResponse.key_pairs`, `WrapDekRequest.recipients`).
fn collect_nested_message_zeroize(
    message: &MessageDescriptor,
    field: &FieldDescriptor,
    zeroizable_messages: &BTreeSet<String>,
    message_mod_path: &str,
    stmts: &mut Vec<String>,
    oneof_arms: &mut BTreeMap<usize, OneofZeroizeGroup>,
) -> Result<(), Box<dyn std::error::Error>> {
    if field.is_map() {
        let Some(entry_msg) = field.kind().as_message().cloned() else {
            return Ok(());
        };
        let val_kind = entry_msg.map_entry_value_field().kind();
        if let Some(val_msg) = val_kind.as_message()
            && zeroizable_messages.contains(val_msg.full_name())
        {
            let ident = to_snake(field.name());
            stmts.push(format!(
                "        for value in self.{ident}.values_mut() {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
            ));
        }
        return Ok(());
    }

    let field_kind = field.kind();
    let Some(target_msg) = field_kind.as_message() else {
        return Ok(());
    };
    if !zeroizable_messages.contains(target_msg.full_name()) {
        return Ok(());
    }

    if let Some(oneof) = field.containing_oneof()
        && !oneof.is_synthetic()
    {
        return record_oneof_zeroize_arm(
            message,
            field,
            oneof.name(),
            oneof.fields().len(),
            message_mod_path,
            oneof_arms,
        );
    }

    let ident = to_snake(field.name());
    if field.is_list() {
        stmts.push(format!(
            "        for value in &mut self.{ident} {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
        ));
    } else {
        // Prost always wraps singular message fields in `Option<T>`.
        stmts.push(format!(
            "        if let ::core::option::Option::Some(value) = &mut self.{ident} {{\n            ::zeroize::Zeroize::zeroize(value);\n        }}"
        ));
    }
    Ok(())
}

fn append_oneof_zeroize_blocks(
    oneof_arms: BTreeMap<usize, OneofZeroizeGroup>,
    stmts: &mut Vec<String>,
) {
    for group in oneof_arms.into_values() {
        let mut block = String::new();
        let _ = writeln!(
            block,
            "        if let ::core::option::Option::Some(oneof_value) = &mut self.{} {{",
            group.field_ident
        );
        let _ = writeln!(block, "            match oneof_value {{");
        for variant in &group.variants {
            let _ = writeln!(
                block,
                "                {}::{variant}(value) => ::zeroize::Zeroize::zeroize(value),",
                group.enum_path
            );
        }
        if group.variants.len() < group.total_arms {
            let _ = writeln!(block, "                _ => {{}}");
        }
        let _ = writeln!(block, "            }}");
        let _ = write!(block, "        }}");
        stmts.push(block);
    }
}

fn emit_zeroize_impl(type_path: &str, stmts: &[String], buf: &mut String) {
    let _ = writeln!(buf);
    let _ = writeln!(buf, "impl ::zeroize::Zeroize for {type_path} {{");
    let _ = writeln!(buf, "    fn zeroize(&mut self) {{");
    for stmt in stmts {
        let _ = writeln!(buf, "{stmt}");
    }
    let _ = writeln!(buf, "    }}");
    let _ = writeln!(buf, "}}");
    let _ = writeln!(buf);
    let _ = writeln!(buf, "impl ::zeroize::ZeroizeOnDrop for {type_path} {{}}");
    let _ = writeln!(buf);
    let _ = writeln!(buf, "impl ::core::ops::Drop for {type_path} {{");
    let _ = writeln!(buf, "    fn drop(&mut self) {{");
    let _ = writeln!(buf, "        ::zeroize::Zeroize::zeroize(self);");
    let _ = writeln!(buf, "    }}");
    let _ = writeln!(buf, "}}");
}

fn collect_message_zeroize(
    message: &MessageDescriptor,
    ext: &ExtensionDescriptor,
    zeroizable_messages: &BTreeSet<String>,
    parent_mods: &[String],
    buf: &mut String,
) -> Result<(), Box<dyn std::error::Error>> {
    if message.is_map_entry() {
        return Ok(());
    }

    let type_name = to_upper_camel(message.name());
    let type_path = if parent_mods.is_empty() {
        type_name
    } else {
        format!("{}::{type_name}", parent_mods.join("::"))
    };

    let mut child_mods = parent_mods.to_vec();
    child_mods.push(to_snake(message.name()));
    let message_mod_path = child_mods.join("::");

    if zeroizable_messages.contains(message.full_name()) {
        let mut stmts = Vec::new();
        let mut oneof_arms = BTreeMap::new();

        for field in message.fields() {
            if has_zeroize_option(&field, ext) {
                collect_annotated_field_zeroize(
                    message,
                    &field,
                    &message_mod_path,
                    &mut stmts,
                    &mut oneof_arms,
                )?;
            } else {
                collect_nested_message_zeroize(
                    message,
                    &field,
                    zeroizable_messages,
                    &message_mod_path,
                    &mut stmts,
                    &mut oneof_arms,
                )?;
            }
        }

        append_oneof_zeroize_blocks(oneof_arms, &mut stmts);
        if !stmts.is_empty() {
            emit_zeroize_impl(&type_path, &stmts, buf);
        }
    }

    for child in message.child_messages() {
        collect_message_zeroize(&child, ext, zeroizable_messages, &child_mods, buf)?;
    }

    Ok(())
}

fn sanitize_identifier(ident: String) -> String {
    match ident.as_str() {
        "as" | "break" | "const" | "continue" | "else" | "enum" | "false" | "fn" | "for" | "if"
        | "impl" | "in" | "let" | "loop" | "match" | "mod" | "move" | "mut" | "pub" | "ref"
        | "return" | "static" | "struct" | "trait" | "true" | "type" | "unsafe" | "use"
        | "where" | "while" | "dyn" | "abstract" | "become" | "box" | "do" | "final" | "macro"
        | "override" | "priv" | "typeof" | "unsized" | "virtual" | "yield" | "async" | "await"
        | "try" | "gen" => format!("r#{ident}"),
        "_" | "super" | "self" | "Self" | "extern" | "crate" => format!("{ident}_"),
        s if s.starts_with(|c: char| c.is_ascii_digit()) => format!("_{ident}"),
        _ => ident,
    }
}

/// Splits an ASCII Protobuf identifier into words matching `heck` / `prost-build`.
fn split_words(input: &str) -> Vec<&str> {
    let bytes = input.as_bytes();
    let mut words = Vec::new();
    let mut start: Option<usize> = None;
    for (i, &ch) in bytes.iter().enumerate() {
        if ch == b'_' {
            if let Some(s) = start.take()
                && let Some(word) = input.get(s..i)
            {
                words.push(word);
            }
            continue;
        }
        let Some(s) = start else {
            start = Some(i);
            continue;
        };
        let prev = i.checked_sub(1).and_then(|idx| bytes.get(idx).copied());
        let next = bytes.get(i + 1).copied();
        let boundary = prev.is_some_and(|p| {
            (p.is_ascii_lowercase() && ch.is_ascii_uppercase())
                || (p.is_ascii_uppercase()
                    && ch.is_ascii_uppercase()
                    && next.is_some_and(|n| n.is_ascii_lowercase()))
                || (p.is_ascii_digit() && ch.is_ascii_uppercase())
        });
        if boundary {
            if let Some(word) = input.get(s..i) {
                words.push(word);
            }
            start = Some(i);
        }
    }
    if let Some(s) = start
        && let Some(word) = input.get(s..)
    {
        words.push(word);
    }
    words
}

fn to_snake(input: &str) -> String {
    let words = split_words(input);
    let mut out = String::with_capacity(input.len() + 4);
    for (idx, word) in words.iter().enumerate() {
        if idx > 0 {
            out.push('_');
        }
        for ch in word.chars() {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        }
    }
    sanitize_identifier(out)
}

fn to_upper_camel(input: &str) -> String {
    let words = split_words(input);
    let mut out = String::with_capacity(input.len());
    for word in words {
        let mut chars = word.chars();
        if let Some(first) = chars.next() {
            for upper in first.to_uppercase() {
                out.push(upper);
            }
            for ch in chars {
                for lower in ch.to_lowercase() {
                    out.push(lower);
                }
            }
        }
    }
    sanitize_identifier(out)
}

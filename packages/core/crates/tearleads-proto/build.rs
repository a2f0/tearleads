//! Compiles the repository's `.proto` schemas into Rust message types, service
//! handler traits, and RPC dispatchers using `protox` and `prost-build` without
//! requiring a system `protoc` binary.

mod build_zeroize;

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

struct TearleadsServiceGenerator;

impl prost_build::ServiceGenerator for TearleadsServiceGenerator {
    fn generate(&mut self, service: prost_build::Service, buf: &mut String) {
        let trait_name = format!("{}Handler", service.name);
        let dispatch_fn_name = format!("dispatch_{}", to_snake_case(&service.name));
        let is_stateful = service.package.starts_with("tearleads.engine.");
        let self_ref = if is_stateful { "&mut self" } else { "&self" };
        let handler_ref = if is_stateful { "&mut H" } else { "&H" };

        let _ = writeln!(buf);
        let _ = writeln!(
            buf,
            "/// Generated {}handler trait for `{}`.",
            if is_stateful { "stateful " } else { "" },
            service.proto_name
        );
        let _ = writeln!(buf, "pub trait {trait_name} {{");
        let _ = writeln!(buf, "    type Error;");
        for method in &service.methods {
            assert!(
                !method.client_streaming && !method.server_streaming,
                "streaming RPC {}.{} is not supported across the unary WASM FFI boundary",
                service.proto_name,
                method.proto_name
            );
            let _ = writeln!(
                buf,
                "    fn {name}({self_ref}, request: {input}) -> Result<{output}, Self::Error>;",
                name = method.name,
                input = method.input_type,
                output = method.output_type,
            );
        }
        let _ = writeln!(buf, "}}");

        let _ = writeln!(buf);
        let _ = writeln!(
            buf,
            "/// Generated binary RPC dispatcher for `{}`.",
            service.proto_name
        );
        let _ = writeln!(buf, "pub fn {dispatch_fn_name}<H, E>(");
        let _ = writeln!(buf, "    handler: {handler_ref},");
        let _ = writeln!(buf, "    method: &str,");
        let _ = writeln!(buf, "    payload: &[u8],");
        let _ = writeln!(
            buf,
            "    on_decode_error: impl FnOnce(prost::DecodeError) -> E,"
        );
        let _ = writeln!(buf, ") -> Option<Result<Vec<u8>, E>>");
        let _ = writeln!(buf, "where");
        let _ = writeln!(buf, "    H: {trait_name}<Error = E>,");
        let service_prefix = if service.package.is_empty() {
            format!("{}/", service.proto_name)
        } else {
            format!("{}.{}/", service.package, service.proto_name)
        };
        let _ = writeln!(buf, "{{");
        let _ = writeln!(
            buf,
            "    let short_method = method.strip_prefix(\"{service_prefix}\")?;"
        );
        let _ = writeln!(buf, "    match short_method {{");
        for method in &service.methods {
            let _ = writeln!(buf, "        \"{}\" => Some({{", method.proto_name);
            let _ = writeln!(
                buf,
                "            let mut req = <{input} as Default>::default();",
                input = method.input_type
            );
            let _ = writeln!(buf, "            prost::Message::merge(&mut req, payload)");
            let _ = writeln!(buf, "                .map_err(on_decode_error)");
            let _ = writeln!(
                buf,
                "                .and_then(|()| handler.{name}(req))",
                name = method.name
            );
            let _ = writeln!(
                buf,
                "                .map(|resp| prost::Message::encode_to_vec(&resp))"
            );
            let _ = writeln!(buf, "        }}),");
        }
        let _ = writeln!(buf, "        _ => None,");
        let _ = writeln!(buf, "    }}");
        let _ = writeln!(buf, "}}");
    }
}

fn to_snake_case(pascal: &str) -> String {
    let mut out = String::with_capacity(pascal.len() + 4);
    for (idx, ch) in pascal.chars().enumerate() {
        if ch.is_uppercase() {
            if idx > 0 {
                out.push('_');
            }
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn collect_proto_files(
    dir: &Path,
    include_billing: bool,
    out: &mut Vec<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            if !include_billing
                && path.file_name().and_then(|n| n.to_str()) == Some("billing")
                && path
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
                    == Some("engine")
            {
                continue;
            }
            collect_proto_files(&path, include_billing, out)?;
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("proto") {
            out.push(path);
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?);
    let proto_root = manifest_dir.join("../../proto");
    let include_billing = std::env::var_os("CARGO_FEATURE_BILLING").is_some();

    println!("cargo:rerun-if-env-changed=CARGO_FEATURE_BILLING");

    let mut proto_files = Vec::new();
    collect_proto_files(&proto_root, include_billing, &mut proto_files)?;
    proto_files.sort();

    println!("cargo:rerun-if-changed={}", proto_root.display());
    for file in &proto_files {
        println!("cargo:rerun-if-changed={}", file.display());
    }

    let mut compiler = protox::Compiler::new([&proto_root])?;
    compiler.include_source_info(true).include_imports(true);
    compiler.open_files(&proto_files)?;
    let pool = compiler.descriptor_pool();
    let file_descriptors = compiler.file_descriptor_set();

    let mut compiled_file_names = BTreeSet::new();
    for file in &proto_files {
        let rel = file.strip_prefix(&proto_root)?;
        compiled_file_names.insert(rel.to_string_lossy().replace('\\', "/"));
    }

    let mut config = prost_build::Config::new();
    config.service_generator(Box::new(TearleadsServiceGenerator));
    config.compile_fds(file_descriptors)?;

    let out_dir = PathBuf::from(std::env::var("OUT_DIR")?);
    build_zeroize::append_zeroize_impls(&pool, &compiled_file_names, &out_dir)?;

    Ok(())
}

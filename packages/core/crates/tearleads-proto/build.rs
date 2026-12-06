//! Compiles the repository's `.proto` schemas into Rust types using `protox`
//! and `prost-build` without requiring a system `protoc` binary.

use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?);
    let proto_root = manifest_dir.join("../../proto");
    let core_proto = proto_root.join("tearleads/core/v1/core.proto");

    println!("cargo:rerun-if-changed={}", core_proto.display());

    let file_descriptors = protox::compile([&core_proto], [&proto_root])?;
    prost_build::Config::new().compile_fds(file_descriptors)?;

    Ok(())
}

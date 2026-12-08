//! Compiles the pinned `SQLite3MultipleCiphers` amalgamation and the Tearleads
//! native POSIX VFS wrapper into a static library linked into `tearleads-sqlite`.

fn main() {
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if target_arch == "wasm32" {
        return;
    }

    let src_dir = sqlite3mc_src::source_dir();
    let amalgamation = src_dir.join(sqlite3mc_src::SOURCE_FILE);

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=csrc/tearleads_sqlite_vfs.c");
    println!("cargo:rerun-if-changed={}", amalgamation.display());

    let mut build = cc::Build::new();
    build
        .file(&amalgamation)
        .file("csrc/tearleads_sqlite_vfs.c")
        .include(src_dir)
        .warnings(false)
        // Match the WASM SQLite3MultipleCiphers compile options so encrypted
        // ChaCha20 store files are 100% binary-compatible across hosts.
        .define("SQLITE_DEFAULT_PAGE_SIZE", "8192")
        .define("SQLITE_DEFAULT_AUTOVACUUM", "0")
        .define("SQLITE_DEFAULT_CACHE_SIZE", "-16384")
        .define("SQLITE_DEFAULT_FILE_PERMISSIONS", "0600")
        .define("SQLITE_DEFAULT_RECURSIVE_TRIGGERS", "1")
        .define("SQLITE_DEFAULT_SYNCHRONOUS", "2")
        .define("SQLITE_DQS", "0")
        .define("SQLITE_ENABLE_API_ARMOR", "1")
        .define("SQLITE_ENABLE_COLUMN_METADATA", "1")
        .define("SQLITE_ENABLE_FTS5", "1")
        .define("SQLITE_ENABLE_MATH_FUNCTIONS", "1")
        .define("SQLITE_ENABLE_RTREE", "1")
        .define("SQLITE_MAX_MMAP_SIZE", "0")
        .define("SQLITE_MAX_VARIABLE_NUMBER", "32766")
        .define("SQLITE_OMIT_LOAD_EXTENSION", "1")
        .define("SQLITE_OMIT_SHARED_CACHE", "1")
        .define("SQLITE_TEMP_STORE", "2")
        .define("SQLITE_THREADSAFE", "1")
        .define("SQLITE_USE_URI", "1")
        .opt_level(2);

    build.compile("tearleads_sqlite3mc");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
        println!("cargo:rustc-link-lib=m");
    }
}

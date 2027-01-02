//! Filesystem-backed [`SeedAssetSource`] locating and reading the pinned
//! `@a2f0/continuity` dataset (`manifest.json`, `tearleads/seed.json`,
//! `tearleads/expectations.json`, and fixture attachment binaries).

use std::fs;
use std::path::{Component, Path, PathBuf};

use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::spec::{
    LoadedContinuityAssets, SeedAssetSource, load_continuity_assets,
};

use crate::error::CliError;
use crate::trace::Tracer;

/// Environment variable overriding the Continuity dataset directory.
pub(crate) const CONTINUITY_DIR_ENV: &str = "TEARLEADS_CONTINUITY_DIR";

/// Maximum single Continuity fixture asset size (`64 MiB`).
const MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;

/// Filesystem [`SeedAssetSource`] anchored at a canonical Continuity `genesis/`
/// directory containing `manifest.json` and `tearleads/seed.json`.
#[derive(Debug, Clone)]
pub(crate) struct FsSeedAssetSource {
    root: PathBuf,
}

impl FsSeedAssetSource {
    /// Opens an explicit Continuity dataset root (accepting either the
    /// `genesis/` directory directly or a package root containing `genesis/`).
    ///
    /// # Errors
    /// Returns [`CliError::Runtime`] if the directory does not exist or lacks
    /// `manifest.json` and `tearleads/seed.json`.
    pub(crate) fn open(dir: &Path) -> Result<Self, CliError> {
        let Some(resolved) = normalize_genesis_dir(dir) else {
            return Err(CliError::Runtime(format!(
                "Continuity dataset directory '{}' does not contain manifest.json and tearleads/seed.json.",
                dir.display()
            )));
        };
        let canonical = fs::canonicalize(&resolved).map_err(|err| {
            CliError::Runtime(format!(
                "Could not resolve Continuity dataset directory '{}': {err}",
                resolved.display()
            ))
        })?;
        Ok(Self { root: canonical })
    }

    /// Discovers the Continuity dataset as [`Self::discover`] does, and reads it.
    ///
    /// # Errors
    /// Returns [`CliError`] if there is no dataset, or if it is damaged.
    pub(crate) fn load(
        explicit: Option<&Path>,
        tracer: &Tracer,
    ) -> Result<(Self, LoadedContinuityAssets), CliError> {
        let mut source = Self::discover(explicit)?;
        let assets = tracer.span("load Continuity dataset", || {
            load_continuity_assets(&mut source).map_err(CliError::from)
        })?;
        Ok((source, assets))
    }

    /// Discovers the Continuity dataset using (in order):
    /// 1. Explicit `--dataset-dir <dir>` flag
    /// 2. `TEARLEADS_CONTINUITY_DIR` environment variable
    /// 3. Ancestor search from the current working directory and executable
    ///    directory for `node_modules/@a2f0/continuity/genesis` or
    ///    `packages/app-domain/node_modules/@a2f0/continuity/genesis`
    ///
    /// # Errors
    /// Returns [`CliError::Runtime`] if no valid dataset directory is found.
    pub(crate) fn discover(explicit: Option<&Path>) -> Result<Self, CliError> {
        if let Some(dir) = explicit {
            return Self::open(dir);
        }
        if let Some(env_val) = std::env::var_os(CONTINUITY_DIR_ENV) {
            if env_val.is_empty() {
                return Err(CliError::Runtime(format!(
                    "{CONTINUITY_DIR_ENV} is set but empty; point it at the Continuity genesis directory."
                )));
            }
            return Self::open(Path::new(&env_val));
        }

        let mut search_roots = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            search_roots.push(cwd);
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            search_roots.push(parent.to_path_buf());
        }

        for start in search_roots {
            if let Some(found) = find_continuity_in_ancestors(&start) {
                return Self::open(&found);
            }
        }

        Err(CliError::Runtime(format!(
            "Could not locate the pinned @a2f0/continuity dataset. Run `bun install` in the repository root, pass --dataset-dir <path>, or set {CONTINUITY_DIR_ENV}."
        )))
    }
}

impl SeedAssetSource for FsSeedAssetSource {
    fn read_path(&mut self, relative_path: &str) -> Result<Vec<u8>, SeedError> {
        let rel = validate_relative_asset_path(relative_path)?;
        let candidate = self.root.join(rel);
        let canonical = fs::canonicalize(&candidate).map_err(|err| {
            SeedError::Asset(format!("Missing seed asset {relative_path}: {err}"))
        })?;
        if !canonical.starts_with(&self.root) {
            return Err(SeedError::Asset(format!(
                "Seed asset escapes dataset root: {relative_path}"
            )));
        }
        let meta = fs::metadata(&canonical).map_err(|err| {
            SeedError::Asset(format!("Could not stat seed asset {relative_path}: {err}"))
        })?;
        if !meta.is_file() {
            return Err(SeedError::Asset(format!(
                "Seed asset is not a regular file: {relative_path}"
            )));
        }
        if meta.len() > MAX_ASSET_BYTES {
            return Err(SeedError::Asset(format!(
                "Seed asset exceeds maximum size ({MAX_ASSET_BYTES} bytes): {relative_path}"
            )));
        }
        fs::read(&canonical).map_err(|err| {
            SeedError::Asset(format!("Could not read seed asset {relative_path}: {err}"))
        })
    }
}

fn normalize_genesis_dir(candidate: &Path) -> Option<PathBuf> {
    if is_genesis_dir(candidate) {
        return Some(candidate.to_path_buf());
    }
    let nested = candidate.join("genesis");
    if is_genesis_dir(&nested) {
        return Some(nested);
    }
    None
}

fn is_genesis_dir(dir: &Path) -> bool {
    dir.join("manifest.json").is_file() && dir.join("tearleads").join("seed.json").is_file()
}

fn find_continuity_in_ancestors(start: &Path) -> Option<PathBuf> {
    let mut current: Option<&Path> = Some(start);
    while let Some(dir) = current {
        let candidates = [
            dir.join("node_modules/@a2f0/continuity/genesis"),
            dir.join("packages/app-domain/node_modules/@a2f0/continuity/genesis"),
        ];
        for candidate in candidates {
            if is_genesis_dir(&candidate) {
                return Some(candidate);
            }
        }
        current = dir.parent();
    }
    None
}

fn validate_relative_asset_path(relative_path: &str) -> Result<PathBuf, SeedError> {
    if relative_path.is_empty()
        || relative_path.contains('\0')
        || relative_path.contains('\\')
        || relative_path.starts_with('/')
    {
        return Err(SeedError::Asset(format!(
            "Invalid seed asset path: {relative_path}"
        )));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(relative_path).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                return Err(SeedError::Asset(format!(
                    "Invalid seed asset path: {relative_path}"
                )));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(SeedError::Asset(format!(
            "Invalid seed asset path: {relative_path}"
        )));
    }
    Ok(out)
}

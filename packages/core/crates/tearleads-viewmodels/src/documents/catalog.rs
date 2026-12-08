//! Document kind classification, extension-based MIME inference, and file
//! upload importer routing (`registry.ts`, `fileMimeType.ts`, `importers.ts`).

const GENERIC_BINARY_MIME_TYPE: &str = "application/octet-stream";

/// Classification of a stored document kind for creation and download UX.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentKindClassification {
    /// Excluded from "New Document" picker (enters via file upload).
    pub is_upload_only: bool,
    /// Carries uploaded bytes as a downloadable attachment.
    pub is_file_backed: bool,
    /// Offered in the "New Document" picker (`!is_upload_only`).
    pub is_creatable: bool,
}

/// Classifies a stored document kind string.
#[must_use]
pub fn classify_document_kind(kind: &str) -> DocumentKindClassification {
    let is_file_backed = matches!(kind, "image" | "audio" | "video" | "pdf" | "generic_file");
    let is_upload_only = is_file_backed || kind == "json_file";
    DocumentKindClassification {
        is_upload_only,
        is_file_backed,
        is_creatable: !is_upload_only,
    }
}

/// Extracts the lowercased extension after the last `'.'`, or `""` when none.
#[must_use]
pub fn get_file_extension(file_name: &str) -> String {
    let Some(dot) = file_name.rfind('.') else {
        return String::new();
    };
    let tail_start = dot.saturating_add(1);
    if tail_start >= file_name.len() {
        return String::new();
    }
    file_name
        .get(tail_start..)
        .map_or_else(String::new, str::to_lowercase)
}

/// Normalizes a declared MIME type by stripping `;parameters`, trimming, and
/// lowercasing.
#[must_use]
pub fn normalize_mime_type(value: &str) -> String {
    value.split(';').next().unwrap_or("").trim().to_lowercase()
}

fn mime_for_extension(ext: &str) -> &'static str {
    match ext {
        "csv" => "text/csv",
        "gif" => "image/gif",
        "jpeg" | "jpg" => "image/jpeg",
        "json" => "application/json",
        "m4a" => "audio/mp4",
        "m4v" | "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "md" => "text/markdown",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "ogv" => "video/ogg",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "txt" => "text/plain",
        "wav" => "audio/wav",
        "webm" => "video/webm",
        "webp" => "image/webp",
        _ => "",
    }
}

/// Result of [`infer_file_mime_type`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InferredFileMime {
    /// Lowercased file extension (empty when absent).
    pub extension: String,
    /// Normalized declared MIME string.
    pub normalized_declared_mime: String,
    /// Effective MIME type (declared unless empty/`application/octet-stream`,
    /// otherwise extension lookup).
    pub inferred_mime_type: String,
}

/// Infers the canonical MIME type for a file from its name and declared type.
#[must_use]
pub fn infer_file_mime_type(file_name: &str, declared_mime_type: &str) -> InferredFileMime {
    let extension = get_file_extension(file_name);
    let normalized = normalize_mime_type(declared_mime_type);
    let inferred = if !normalized.is_empty() && normalized != GENERIC_BINARY_MIME_TYPE {
        normalized.clone()
    } else {
        mime_for_extension(&extension).to_owned()
    };
    InferredFileMime {
        extension,
        normalized_declared_mime: normalized,
        inferred_mime_type: inferred,
    }
}

fn is_env_file_name(file_name: &str) -> bool {
    let normalized = file_name.trim().to_lowercase();
    if normalized == ".env"
        || normalized.starts_with(".env.")
        || normalized.as_bytes().ends_with(b".env")
    {
        return true;
    }
    if let Some(pos) = normalized.rfind(".env.") {
        let suffix = normalized.get(pos + 5..).unwrap_or("");
        return !suffix.is_empty()
            && suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    }
    false
}

/// Target document kind and size limit bucket for an imported file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentFileImportClassification {
    /// Target stored document kind (`"note"`, `"env_file"`, `"json_file"`,
    /// `"image"`, `"audio"`, `"video"`, `"pdf"`, or `"generic_file"`).
    pub document_kind: &'static str,
    /// Effective inferred MIME type.
    pub inferred_mime_type: String,
    /// `true` for binary attachment kinds (1 GiB ceiling); `false` for text
    /// kinds (`note`, `env_file`, `json_file`, 5 MiB ceiling).
    pub is_binary_max_size: bool,
}

/// Classifies an uploaded file into its importer document kind and size policy.
#[must_use]
pub fn classify_document_file_import(
    file_name: &str,
    declared_mime_type: &str,
) -> DocumentFileImportClassification {
    let mime = infer_file_mime_type(file_name, declared_mime_type);
    if is_env_file_name(file_name) {
        return DocumentFileImportClassification {
            document_kind: "env_file",
            inferred_mime_type: mime.inferred_mime_type,
            is_binary_max_size: false,
        };
    }

    let declared = mime.normalized_declared_mime.as_str();
    let by_mime = if declared == "application/json" || declared.ends_with("+json") {
        Some(("json_file", false))
    } else if declared.starts_with("text/") || declared == "application/csv" {
        Some(("note", false))
    } else if declared.starts_with("image/") {
        Some(("image", true))
    } else if declared.starts_with("audio/") {
        Some(("audio", true))
    } else if declared.starts_with("video/") {
        Some(("video", true))
    } else if declared == "application/pdf" {
        Some(("pdf", true))
    } else {
        None
    };

    let (document_kind, is_binary_max_size) = by_mime.unwrap_or(match mime.extension.as_str() {
        "json" => ("json_file", false),
        "csv" | "md" | "txt" => ("note", false),
        "gif" | "jpeg" | "jpg" | "png" | "svg" | "webp" => ("image", true),
        "m4a" | "mp3" | "ogg" | "wav" => ("audio", true),
        "m4v" | "mov" | "mp4" | "ogv" | "webm" => ("video", true),
        "pdf" => ("pdf", true),
        _ => ("generic_file", true),
    });

    DocumentFileImportClassification {
        document_kind,
        inferred_mime_type: mime.inferred_mime_type,
        is_binary_max_size,
    }
}

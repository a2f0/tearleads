use crate::client::v1 as client;
use crate::viewmodels::v1 as viewmodels;
use crate::viewmodels::v1::TransitionPdfPreviewResponse as PreviewAnswer;
use crate::{UnknownVariant, WireEnum};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Storage {
    OpfsWorker,
    InMemory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Crypto {
    WebCrypto,
    NativeRust,
}

wire_enums! {
    Storage = client::StorageBackend { OpfsWorker, InMemory; NativeSqlite };
    Crypto = client::BulkCryptoBackend { WebCrypto, NativeRust } else "name a crypto backend";
}

/// What the macros return errors as: any type made from an [`UnknownVariant`].
#[derive(Debug, PartialEq, Eq)]
struct Refused(&'static str);

impl From<UnknownVariant> for Refused {
    fn from(refusal: UnknownVariant) -> Self {
        Self(refusal.0)
    }
}

fn read_optional_crypto(raw: i32) -> Result<Option<Crypto>, Refused> {
    let crypto = read_variant!(raw, client::BulkCryptoBackend {
        Unspecified => None,
        WebCrypto => Some(Crypto::WebCrypto),
        NativeRust => Some(Crypto::NativeRust),
    } else "unknown crypto backend");
    Ok(crypto)
}

#[derive(Debug, PartialEq)]
enum Preview {
    Idle,
    Loading { run: f64, storage_key: String },
    Failed { run: f64, message: String },
}

fn read_preview(reply: viewmodels::TransitionPdfPreviewResponse) -> Result<Preview, Refused> {
    let preview = read_variant!(reply.status, viewmodels::PdfPreviewStatus => Preview {
        Idle,
        Loading { run: reply.run, storage_key: reply.storage_key },
        Failed { run: reply.run, message: reply.message };
        Loaded,
    });
    Ok(preview)
}

fn write_preview(preview: Preview) -> viewmodels::TransitionPdfPreviewResponse {
    let mut reply = viewmodels::TransitionPdfPreviewResponse {
        changed: true,
        ..Default::default()
    };
    write_variant!(reply, preview, Preview => viewmodels::PdfPreviewStatus {
        Idle,
        Loading { run, storage_key: format!("{storage_key}!") },
        Failed { message; .. },
    });
    reply
}

#[test]
fn an_enum_maps_to_the_wire_value_of_the_same_name() {
    for (rust, wire) in [
        (Storage::OpfsWorker, client::StorageBackend::OpfsWorker),
        (Storage::InMemory, client::StorageBackend::InMemory),
    ] {
        assert_eq!(rust.to_wire(), i32::from(wire));
        assert_eq!(Storage::from_wire(wire.into()), Ok(rust));
    }
    assert_eq!(
        Crypto::from_wire(Crypto::NativeRust.to_wire()),
        Ok(Crypto::NativeRust)
    );
    assert_eq!(
        Crypto::from_wire(Crypto::WebCrypto.to_wire()),
        Ok(Crypto::WebCrypto)
    );
}

#[test]
fn an_unknown_wire_value_is_refused_by_name() {
    // Unspecified, one the table refuses, and two that the schema does not know.
    for raw in [0, client::StorageBackend::NativeSqlite.into(), 99, -1] {
        assert_eq!(
            Storage::from_wire(raw),
            Err(UnknownVariant("invalid Storage"))
        );
    }
    assert_eq!(
        Crypto::from_wire(0),
        Err(UnknownVariant("name a crypto backend"))
    );
}

#[test]
fn a_list_can_give_unspecified_a_value() {
    assert_eq!(read_optional_crypto(0), Ok(None));
    assert_eq!(
        read_optional_crypto(Crypto::WebCrypto.to_wire()),
        Ok(Some(Crypto::WebCrypto))
    );
    assert_eq!(
        read_optional_crypto(99),
        Err(Refused("unknown crypto backend"))
    );
}

#[test]
fn a_variant_reads_only_its_own_fields() {
    let reply = |status: viewmodels::PdfPreviewStatus| viewmodels::TransitionPdfPreviewResponse {
        status: status.into(),
        run: 2.0,
        storage_key: "key".to_owned(),
        message: "broken".to_owned(),
        ..Default::default()
    };
    assert_eq!(
        read_preview(reply(viewmodels::PdfPreviewStatus::Idle)),
        Ok(Preview::Idle)
    );
    assert_eq!(
        read_preview(reply(viewmodels::PdfPreviewStatus::Loading)),
        Ok(Preview::Loading {
            run: 2.0,
            storage_key: "key".to_owned()
        })
    );
    assert_eq!(
        read_preview(reply(viewmodels::PdfPreviewStatus::Failed)),
        Ok(Preview::Failed {
            run: 2.0,
            message: "broken".to_owned()
        })
    );
    for status in [
        viewmodels::PdfPreviewStatus::Unspecified,
        viewmodels::PdfPreviewStatus::Loaded,
    ] {
        assert_eq!(
            read_preview(reply(status)),
            Err(Refused("invalid PdfPreviewStatus"))
        );
    }
}

#[test]
fn a_variant_writes_its_status_and_fields_and_leaves_the_rest() {
    let idle = write_preview(Preview::Idle);
    assert_eq!(idle.status(), viewmodels::PdfPreviewStatus::Idle);
    assert!(idle.changed && idle.storage_key.is_empty() && idle.message.is_empty());

    let loading = write_preview(Preview::Loading {
        run: 3.0,
        storage_key: "key".to_owned(),
    });
    assert_eq!(loading.status(), viewmodels::PdfPreviewStatus::Loading);
    assert_eq!((loading.run, loading.storage_key.as_str()), (3.0, "key!"));

    let failed = write_preview(Preview::Failed {
        run: 4.0,
        message: "broken".to_owned(),
    });
    assert_eq!(failed.status(), viewmodels::PdfPreviewStatus::Failed);
    assert_eq!((failed.run, failed.message.as_str()), (0.0, "broken"));
}

trait Service {
    type Error;
    fn preview(
        &self,
        request: viewmodels::TransitionPdfPreviewResponse,
    ) -> Result<viewmodels::TransitionPdfPreviewResponse, Self::Error>;
}

struct Handler;

impl Service for Handler {
    type Error = Refused;

    forward_rpcs! {
        viewmodels;
        preview(TransitionPdfPreviewResponse) -> TransitionPdfPreviewResponse
            = |request| read_preview(request).map(write_preview);
    }
}

#[test]
fn a_forwarded_method_answers_like_its_handler() {
    let request = write_preview(Preview::Idle);
    assert_eq!(Handler.preview(request.clone()), Ok(request));
    assert_eq!(
        Handler.preview(viewmodels::TransitionPdfPreviewResponse::default()),
        Err(Refused("invalid PdfPreviewStatus"))
    );
}

#[test]
fn a_message_takes_the_named_fields_and_converts_the_rest() {
    struct Opened {
        storage_key: String,
        changed: bool,
        open_error: Option<&'static str>,
        run: u32,
    }
    fn open_error_text(error: Option<&str>) -> Option<String> {
        error.map(|error| format!("{error}!"))
    }

    let opened = Opened {
        storage_key: "key".to_owned(),
        changed: true,
        open_error: Some("broken"),
        run: 2,
    };
    let message = message_from!(opened => PreviewAnswer {
        status: viewmodels::PdfPreviewStatus::Failed.into(),
        storage_key, changed, use_event_bytes: false,
        message: String::new(),
        run: f64::from(opened.run) + 1.0;
        open_error_text(open_error)
    });
    let expected = PreviewAnswer {
        status: viewmodels::PdfPreviewStatus::Failed.into(),
        run: 3.0,
        storage_key: "key".to_owned(),
        open_error: Some("broken!".to_owned()),
        message: String::new(),
        use_event_bytes: false,
        changed: true,
    };
    assert_eq!(message, expected);
}

//! What each C entry point answers when it refuses: status, kind and message.

#![allow(clippy::unwrap_used, unsafe_code)]

use std::ptr;

use crate::engine_tests::take_bytes;
use crate::*;

type Bytes = (*const u8, u64);

/// A null pointer that claims to have a byte.
const NULL: Bytes = (ptr::null(), 1);
const NOT_UTF8: &[u8] = &[0xff];

fn raw(bytes: &[u8]) -> Bytes {
    (bytes.as_ptr(), u64::try_from(bytes.len()).unwrap())
}

/// Calls an entry point with fresh outputs, and returns `status payload`.
fn outcome(call: impl FnOnce(*mut u64, *mut u64) -> i32) -> String {
    let (mut out_ptr, mut out_len) = (0, 0);
    let status = call(&raw mut out_ptr, &raw mut out_len);
    let payload = take_bytes(out_ptr, out_len);
    format!("{status} {}", String::from_utf8(payload).unwrap())
}

fn invalid(message: &str) -> String {
    format!(r#"1 {{"kind":"invalid","message":"{message}"}}"#)
}

const NULL_INPUT: &str = "Null input pointer with non-zero length.";

/// Replaces each input in turn by a null pointer, and expects the same refusal.
fn refuses_each_null<const N: usize>(good: [Bytes; N], call: impl Fn([Bytes; N]) -> String) {
    for index in 0..N {
        let mut inputs = good;
        if let Some(input) = inputs.get_mut(index) {
            *input = NULL;
        }
        assert_eq!(call(inputs), invalid(NULL_INPUT), "input {index}");
    }
}

#[test]
fn bulk_crypto_and_rpc_refuse_null_inputs_and_bad_keys() {
    let (key, iv, text) = ([1_u8; 32], [2_u8; 12], [3_u8; 20]);
    let aead = |seal: bool, [k, i, a, t]: [Bytes; 4]| {
        outcome(|p, l| unsafe {
            if seal {
                tearleads_native_aead_seal(k.0, k.1, i.0, i.1, a.0, a.1, t.0, t.1, p, l)
            } else {
                tearleads_native_aead_open(k.0, k.1, i.0, i.1, a.0, a.1, t.0, t.1, p, l)
            }
        })
    };
    let chunk = |seal: bool, [k, i, f, c, t]: [Bytes; 5]| {
        outcome(|p, l| unsafe {
            if seal {
                tearleads_native_backup_chunk_seal(
                    k.0, k.1, i.0, i.1, 0, f.0, f.1, c.0, c.1, t.0, t.1, p, l,
                )
            } else {
                tearleads_native_backup_chunk_open(
                    k.0, k.1, i.0, i.1, 0, f.0, f.1, c.0, c.1, t.0, t.1, p, l,
                )
            }
        })
    };
    let (key, iv, text, short) = (raw(&key), raw(&iv), raw(&text), raw(&[1_u8; 31]));
    for seal in [true, false] {
        refuses_each_null([key, iv, text, text], |inputs| aead(seal, inputs));
        refuses_each_null([key, iv, text, text, text], |inputs| chunk(seal, inputs));
    }
    assert_eq!(
        aead(true, [short, iv, text, text]),
        invalid("invalid port input: AES-256-GCM requires a 32-byte key")
    );
    assert_eq!(
        aead(false, [short, iv, text, text]),
        invalid("invalid port input: AES-256-GCM requires a 32-byte key")
    );
    assert_eq!(
        aead(false, [key, iv, text, text]),
        r#"1 {"kind":"crypto","message":"bulk crypto authentication failed: AES-256-GCM authentication tag verification failed"}"#
    );
    for seal in [true, false] {
        assert_eq!(
            chunk(seal, [key, iv, text, text, text]),
            invalid("invalid port input: Backup file header length is invalid.")
        );
    }
    refuses_each_null([text], |[request]| {
        outcome(|p, l| unsafe { tearleads_native_dispatch_rpc(request.0, request.1, p, l) })
    });
}

#[test]
fn sqlite_refuses_bad_inputs_and_leaves_the_handle_alone() {
    let (dir, key) = (crate::engine_tests::temp_dir("refusals"), [1_u8; 32]);
    let path = dir.join("store.db");
    let (path, key) = (raw(path.to_str().unwrap().as_bytes()), raw(&key));
    let open = |path: Bytes, key: Bytes| {
        let mut handle = 77;
        let answer = outcome(|p, l| unsafe {
            tearleads_native_sqlite_open_persistent(
                path.0,
                path.1,
                key.0,
                key.1,
                0,
                &raw mut handle,
                p,
                l,
            )
        });
        assert_eq!(handle, 77);
        answer
    };
    refuses_each_null([path, key], |[path, key]| open(path, key));
    assert_eq!(
        open(raw(NOT_UTF8), key),
        invalid("Database path is not valid UTF-8.")
    );
    assert_eq!(
        open(path, raw(&[1; 31])),
        invalid("A store key is 32 bytes.")
    );
    // The store guard does not know a path through a symlink, like `/var` on macOS, until its
    // folder exists, and would answer `lock_lost`.
    let missing = dir.canonicalize().unwrap().join("missing").join("store.db");
    assert_eq!(
        open(raw(missing.to_str().unwrap().as_bytes()), key),
        r#"1 {"kind":"sqlite","message":"SQLITE_CANTOPEN: unable to open database file","sqliteMessage":"SQLITE_CANTOPEN: unable to open database file"}"#
    );

    let null_handle = invalid("Null out_handle pointer.");
    let memory =
        outcome(|p, l| unsafe { tearleads_native_sqlite_open_memory(ptr::null_mut(), p, l) });
    assert_eq!(memory, null_handle);
    let persistent = outcome(|p, l| unsafe {
        tearleads_native_sqlite_open_persistent(
            path.0,
            path.1,
            key.0,
            key.1,
            0,
            ptr::null_mut(),
            p,
            l,
        )
    });
    assert_eq!(persistent, null_handle);

    let (mut handle, mut err_ptr, mut err_len) = (0, 5, 6);
    let status = unsafe {
        tearleads_native_sqlite_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
    };
    assert_eq!((status, err_ptr, err_len), (0, 5, 6));
    let exec = |handle: u64, request: Bytes| {
        outcome(|p, l| unsafe { tearleads_native_sqlite_exec(handle, request.0, request.1, p, l) })
    };
    refuses_each_null([path], |[request]| exec(handle, request));
    for (request, expected) in [
        ("{", invalid("Invalid SQL exec request JSON: EOF while parsing an object at line 1 column 1")),
        ("[]", invalid("SQL exec request must be a JSON object.")),
        ("{}", invalid("SQL exec request missing string field `sql`.")),
        (r#"{"sql":"SELECT 1","rowMode":"x"}"#, invalid("Unsupported SQL rowMode: x")),
        (r#"{"sql":"SELECT * FROM missing"}"#, r#"1 {"kind":"sqlite","message":"SQLITE_ERROR: no such table: missing","sqliteMessage":"SQLITE_ERROR: no such table: missing"}"#.to_owned()),
    ] {
        assert_eq!(exec(handle, raw(request.as_bytes())), expected, "{request}");
    }
    assert_eq!(unsafe { tearleads_native_sqlite_close(handle) }, 0);
    assert_eq!(
        exec(handle, raw(br#"{"sql":"SELECT 1"}"#)),
        invalid("SQLite connection handle is closed or invalid.")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn engine_handles_refuse_bad_inputs() {
    let (dir, key) = (crate::engine_tests::temp_dir("refusals-engine"), [1_u8; 32]);
    let (db, blobs) = (dir.join("store.db"), dir.join("blobs"));
    let (db, key) = (raw(db.to_str().unwrap().as_bytes()), raw(&key));
    let blobs = raw(blobs.to_str().unwrap().as_bytes());
    let open = |db: Bytes, key: Bytes, blobs: Bytes, handle: *mut u64| {
        outcome(|p, l| unsafe {
            tearleads_native_engine_open_persistent(
                db.0, db.1, key.0, key.1, blobs.0, blobs.1, 0, handle, p, l,
            )
        })
    };
    let mut handle = 77;
    let out = &raw mut handle;
    refuses_each_null([db, key, blobs], |[db, key, blobs]| {
        open(db, key, blobs, out)
    });
    for (answer, message) in [
        (
            open(raw(NOT_UTF8), key, blobs, out),
            "DB path is not UTF-8.",
        ),
        (
            open(db, key, raw(NOT_UTF8), out),
            "Blob directory path is not UTF-8.",
        ),
        (
            open(db, raw(&[1; 31]), blobs, out),
            "A store key is 32 bytes.",
        ),
        (
            open(db, key, blobs, ptr::null_mut()),
            "Null out_handle pointer.",
        ),
        (
            outcome(|p, l| unsafe { tearleads_native_engine_open_memory(ptr::null_mut(), p, l) }),
            "Null out_handle pointer.",
        ),
    ] {
        assert_eq!(answer, invalid(message));
    }
    assert_eq!(handle, 77);

    let unknown = invalid("Native engine handle is closed or invalid.");
    let call = |request: Bytes| {
        outcome(|p, l| unsafe { tearleads_native_engine_proto_call(0, request.0, request.1, p, l) })
    };
    let background = |request: Bytes| {
        outcome(|p, l| unsafe {
            tearleads_native_engine_run_background_sync(0, request.0, request.1, p, l)
        })
    };
    let enable = |config: Bytes| {
        outcome(|p, l| unsafe {
            tearleads_native_engine_enable_native_sync(0, config.0, config.1, p, l)
        })
    };
    refuses_each_null([key], |[request]| call(request));
    refuses_each_null([key], |[request]| background(request));
    refuses_each_null([key], |[config]| enable(config));
    assert_eq!(call(key), unknown);
    assert_eq!(background(key), unknown);
    assert_eq!(enable(raw(br#"{"enabled":false}"#)), unknown);
    assert_eq!(
        enable(raw(b"{")),
        invalid("Invalid native sync config JSON: EOF while parsing an object at line 1 column 1")
    );
    let polled = outcome(|p, l| unsafe { tearleads_native_engine_poll_events(0, 3, 0, p, l) });
    assert_eq!(polled, r#"0 {"closed":true,"epoch":3,"events":[]}"#);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn keychain_refuses_bad_labels_before_it_asks_the_system() {
    let (service, account) = (raw(b"com.tearleads.test"), raw(b"account"));
    let get = |service: Bytes, account: Bytes, flag: *mut u8| {
        outcome(|p, l| unsafe {
            tearleads_native_keychain_get(service.0, service.1, account.0, account.1, flag, p, l)
        })
    };
    let delete = |service: Bytes, account: Bytes, flag: *mut u8| {
        outcome(|p, l| unsafe {
            tearleads_native_keychain_delete(service.0, service.1, account.0, account.1, flag, p, l)
        })
    };
    let set = |service: Bytes, account: Bytes, secret: Bytes| {
        outcome(|p, l| unsafe {
            tearleads_native_keychain_set(
                service.0, service.1, account.0, account.1, secret.0, secret.1, p, l,
            )
        })
    };
    let mut flag = 9;
    let out = &raw mut flag;
    refuses_each_null([service, account], |[s, a]| get(s, a, out));
    refuses_each_null([service, account], |[s, a]| delete(s, a, out));
    refuses_each_null([service, account, service], |[s, a, secret]| {
        set(s, a, secret)
    });
    for (bad, problem) in [
        (raw(b""), "must be non-empty."),
        (raw(b"a\0b"), "must not contain NUL bytes."),
        (raw(NOT_UTF8), "must be valid UTF-8."),
    ] {
        let service_problem = invalid(&format!("Keychain service {problem}"));
        let account_problem = invalid(&format!("Keychain account {problem}"));
        assert_eq!(get(bad, bad, out), service_problem);
        assert_eq!(set(bad, bad, NULL), service_problem);
        assert_eq!(delete(bad, bad, out), service_problem);
        assert_eq!(get(service, bad, out), account_problem);
        assert_eq!(set(service, bad, NULL), account_problem);
        assert_eq!(delete(service, bad, out), account_problem);
    }
    assert_eq!(flag, 0);
    let null = ptr::null_mut();
    assert_eq!(
        get(service, account, null),
        invalid("Null out_found pointer.")
    );
    assert_eq!(
        delete(service, account, null),
        invalid("Null out_deleted pointer.")
    );
}

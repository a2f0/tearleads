use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_CHUNK_SIZE;
use tearleads_engine::blobs::{BlobByteSource, BlobError, BlobStorePort, read_all_blob_source};
use zeroize::Zeroizing;

use crate::disk_blobs::{
    BLOB_TEMP_MARK, DiskBlobStore, FileBlobSource, open_encrypted_disk_blob_store,
};
use crate::store_lock::StoreLock;
use crate::test_support::{TestDir, short_lock_options};

struct PatternSource {
    len: u64,
    seed: u8,
    max_read: AtomicUsize,
}

impl PatternSource {
    fn new(len: u64, seed: u8) -> Self {
        Self {
            len,
            seed,
            max_read: AtomicUsize::new(0),
        }
    }
}

impl BlobByteSource for PatternSource {
    fn byte_length(&self) -> u64 {
        self.len
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let end = offset
            .checked_add(u64::try_from(len).unwrap_or(u64::MAX))
            .ok_or_else(|| BlobError::InvalidInput("overflow".to_owned()))?;
        if end > self.len {
            return Err(BlobError::InvalidInput("out of bounds".to_owned()));
        }
        self.max_read.fetch_max(len, Ordering::Relaxed);
        let mut out = vec![0_u8; len];
        for (idx, b) in out.iter_mut().enumerate() {
            let pos = offset + u64::try_from(idx).unwrap_or(0);
            *b = u8::try_from((pos.wrapping_mul(19).wrapping_add(u64::from(self.seed))) % 251)
                .unwrap_or(0);
        }
        Ok(out)
    }
}

fn assert_no_temp_files(directory: &Path, when: &str) -> Result<(), std::io::Error> {
    for entry in fs::read_dir(directory)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        assert!(
            !name.contains(BLOB_TEMP_MARK),
            "temp file left {when}: {name}"
        );
    }
    Ok(())
}

/// Claims ten bytes and holds four.
struct ShortSource;

impl BlobByteSource for ShortSource {
    fn byte_length(&self) -> u64 {
        10
    }

    fn read_range(&self, _offset: u64, _len: usize) -> Result<Vec<u8>, BlobError> {
        Ok(vec![0xBB; 4])
    }
}

#[test]
fn a_source_that_ends_early_leaves_the_stored_file_as_it_was()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TestDir::new("short-source")?;
    let mut store = DiskBlobStore::open_locked(
        tmp.path().to_path_buf(),
        Zeroizing::new([0x41_u8; 32]),
        std::sync::Arc::new(|| Ok(())),
    )?;
    store.write_blob("file", b"stored before")?;
    assert!(store.write_byte_source("file", &ShortSource).is_err());
    assert_eq!(
        store.read_blob("file")?.as_deref(),
        Some(&b"stored before"[..])
    );
    assert_no_temp_files(tmp.path(), "by a short source")?;
    Ok(())
}

struct FailingSource(u64);

impl BlobByteSource for FailingSource {
    fn byte_length(&self) -> u64 {
        self.0
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        if offset > 0 {
            return Err(BlobError::Io("injected source read failure".to_owned()));
        }
        Ok(vec![0xAA_u8; len])
    }
}

#[test]
fn file_blob_source_positional_reads_bounds_and_non_regular_refusal()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TestDir::new("file-src")?;
    let path = tmp.path().join("sample.bin");
    let data: Vec<u8> = (0_u32..4096)
        .map(|i| u8::try_from((i * 13 + 5) % 251).unwrap_or(0))
        .collect();
    fs::write(&path, &data)?;

    let src = FileBlobSource::open_regular(&path)?;
    assert_eq!(src.byte_length(), 4096);
    assert_eq!(src.read_range(0, 0)?, b"");
    assert_eq!(
        src.read_range(3000, 500)?,
        data.get(3000..3500).unwrap_or(&[])
    );
    assert_eq!(src.read_range(12, 64)?, data.get(12..76).unwrap_or(&[]));
    assert!(matches!(
        src.read_range(4000, 97),
        Err(BlobError::InvalidInput(_))
    ));

    // Directory and symlink must be refused.
    assert!(FileBlobSource::open_regular(tmp.path()).is_err());
    #[cfg(unix)]
    {
        let link = tmp.path().join("sample.link");
        std::os::unix::fs::symlink(&path, &link)?;
        assert!(FileBlobSource::open_regular(&link).is_err());
    }
    Ok(())
}

#[test]
fn disk_blob_store_streaming_multi_chunk_encrypted_write_read_identity_and_lock_loss()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TestDir::new("disk-enc")?;
    let lock_path = tmp.path().join("lock");
    let blobs_dir = tmp.path().join("blobs");
    fs::create_dir_all(&blobs_dir)?;

    let lock = StoreLock::acquire(lock_path.clone(), &short_lock_options())?;

    let mut store = open_encrypted_disk_blob_store(
        blobs_dir.clone(),
        "ns-disk-stream",
        Zeroizing::new([0x31_u8; 32]),
        Zeroizing::new([0x41_u8; 32]),
        lock.write_guard(),
    )?;

    // Stream > 5 MiB (2 encrypted chunks) through EncryptedDiskBlobStore.
    let len = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE + 128 * 1024).unwrap_or(0);
    let src = PatternSource::new(len, 0x7E);
    store.write_byte_source("att/multi", &src)?;
    assert!(src.max_read.load(Ordering::Relaxed) <= ENCRYPTED_BLOB_CHUNK_SIZE);

    // Check 0600 permissions and absence of leftover temp files.
    let blob_path = store.inner().path_for("att/multi")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(&blob_path)?.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert_no_temp_files(&blobs_dir, "after a write")?;

    // Open decrypted byte source and read across the 5 MiB chunk boundary.
    let opened = store
        .open_byte_source("att/multi")?
        .ok_or("expected multi-chunk blob")?;
    assert_eq!(opened.byte_length(), len);
    let boundary = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE - 512).unwrap_or(0);
    assert_eq!(
        opened.read_range(boundary, 1024)?,
        src.read_range(boundary, 1024)?
    );

    // Mid-stream failing source must clean up its temp file and preserve prior committed blob.
    let fail_src = FailingSource(u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE + 4096).unwrap_or(0));
    assert!(store.write_byte_source("att/multi", &fail_src).is_err());
    assert_no_temp_files(&blobs_dir, "after a read error")?;
    assert_eq!(opened.read_range(0, 256)?, src.read_range(0, 256)?);

    // Raw DiskBlobSource detects underlying file replacement via FileIdentity.
    let mut raw_ro =
        DiskBlobStore::open_readonly(blobs_dir.clone(), Zeroizing::new([0x41_u8; 32]))?;
    let raw_src = raw_ro
        .open_byte_source("att/multi")?
        .ok_or("expected raw disk blob")?;
    assert!(read_all_blob_source(&*raw_src)?.len() > ENCRYPTED_BLOB_CHUNK_SIZE);
    let updated_src = PatternSource::new(64, 0x22);
    store.write_byte_source("att/multi", &updated_src)?;
    assert!(matches!(raw_src.read_range(0, 16), Err(BlobError::Io(_))));

    // Losing the store lock causes write_byte_source to fail closed with no temp leak.
    fs::write(
        &lock_path,
        "{\"hostname\":\"other\",\"pid\":999999,\"token\":\"stolen\"}\n",
    )?;
    assert!(
        store
            .write_byte_source("att/blocked", &updated_src)
            .is_err()
    );
    assert_no_temp_files(&blobs_dir, "after the lock was lost")?;
    lock.release();
    Ok(())
}

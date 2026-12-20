#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::io::{Read as _, Write as _};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::{Compression, GzBuilder};

use super::{crc32, gzip_compress, gzip_decompress_bounded};

/// Bytes without a pattern that deflate could shorten.
fn noise(length: usize) -> Vec<u8> {
    let mut state = 1_u32;
    let next = || {
        state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        state.to_be_bytes()[0]
    };
    std::iter::repeat_with(next).take(length).collect()
}

/// Every length around the eight bytes that the checksum takes at once, text
/// with repeats, and data of several deflate blocks.
fn samples() -> Vec<Vec<u8>> {
    let mut samples: Vec<Vec<u8>> = (0..=17).map(noise).collect();
    samples.push(br#"{"rows":[{"id":"note","size":37}]}"#.repeat(3_000));
    samples.push(noise(300_000));
    samples
}

fn compress_with_flate2(encoder: GzEncoder<Vec<u8>>, plaintext: &[u8]) -> Vec<u8> {
    let mut encoder = encoder;
    encoder.write_all(plaintext).unwrap();
    encoder.finish().unwrap()
}

#[test]
fn crc32_has_the_published_check_value() {
    assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
}

#[test]
fn writes_the_bytes_that_flate2s_gzip_encoder_writes() {
    for plaintext in samples() {
        let encoder = GzEncoder::new(Vec::new(), Compression::default());
        assert!(
            gzip_compress(&plaintext).unwrap() == compress_with_flate2(encoder, &plaintext),
            "{} bytes",
            plaintext.len()
        );
    }
}

#[test]
fn flate2_reads_what_it_writes() {
    for plaintext in samples() {
        let gzip = gzip_compress(&plaintext).unwrap();
        let mut read = Vec::new();
        GzDecoder::new(&gzip[..]).read_to_end(&mut read).unwrap();
        assert!(read == plaintext, "{} bytes", plaintext.len());
    }
}

#[test]
fn reads_what_flate2_writes_at_every_level_and_on_other_systems() {
    for plaintext in samples() {
        for level in 0..=9 {
            let encoder = GzBuilder::new()
                .mtime(1_781_518_830)
                .operating_system(3)
                .write(Vec::new(), Compression::new(level));
            let gzip = compress_with_flate2(encoder, &plaintext);
            assert!(
                gzip_decompress_bounded(&gzip).unwrap() == plaintext,
                "{} bytes at level {level}",
                plaintext.len()
            );
        }
    }
}

#[test]
fn refuses_a_stream_with_any_byte_of_the_trailer_changed() {
    for plaintext in samples() {
        let gzip = gzip_compress(&plaintext).unwrap();
        for position in gzip.len() - 8..gzip.len() {
            let mut changed = gzip.clone();
            changed[position] ^= 1;
            let err = gzip_decompress_bounded(&changed).unwrap_err();
            assert!(err.to_string().contains("wrong checksum or length"));
        }
    }
}

#[test]
fn refuses_a_stream_that_is_cut_or_continued() {
    let gzip = gzip_compress(b"one backup chunk, one backup chunk").unwrap();
    for length in 0..gzip.len() {
        gzip_decompress_bounded(&gzip[..length]).unwrap_err();
    }
    gzip_decompress_bounded(&[&gzip[..], &[0]].concat()).unwrap_err();
    gzip_decompress_bounded(&[&gzip[..], &gzip[..]].concat()).unwrap_err();
}

#[test]
fn refuses_another_format_and_optional_header_fields() {
    let gzip = gzip_compress(b"one backup chunk").unwrap();
    for position in 0..4 {
        let mut changed = gzip.clone();
        changed[position] ^= 1;
        let err = gzip_decompress_bounded(&changed).unwrap_err();
        assert!(err.to_string().contains("unsupported header"));
    }
}

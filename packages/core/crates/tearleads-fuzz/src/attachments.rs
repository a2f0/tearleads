//! Bolero fuzz harnesses for attachment blob v2 envelope parsing and multipart
//! upload layout slicing (`tearleads_engine::sync::attachments`).

use tearleads_engine::sync::attachments::{EncryptedUploadPartsLayout, parse_blob_v2_envelope};

pub(crate) fn check_parse_blob_v2_envelope(bytes: &[u8]) {
    if let Ok(parsed) = parse_blob_v2_envelope(bytes) {
        assert!(parsed.payload_offset <= bytes.len());
        assert!(parsed.header.chunk_count >= 1);
        assert!(parsed.header.content_key_epoch >= 1);
    }
}

#[test]
fn fuzz_parse_blob_v2_envelope_never_panics() {
    bolero::check!().for_each(check_parse_blob_v2_envelope);
}

#[test]
fn fuzz_multipart_upload_layout_preserves_exact_total_bytes() {
    bolero::check!().with_type::<(Vec<u8>, u8, u16)>().for_each(
        |(header, stride_raw, chunks_len_raw)| {
            let stride = usize::from(*stride_raw).max(1);
            let body_len = usize::from(*chunks_len_raw % 256);
            let total = header.len() + body_len;
            if total == 0 {
                return;
            }
            let Ok(layout) = EncryptedUploadPartsLayout::new(total as u64, stride, header.clone())
            else {
                return;
            };
            let body: Vec<u8> = (0..body_len)
                .map(|i| u8::try_from(i % 251).unwrap_or(0))
                .collect();
            let mut expected = header.clone();
            expected.extend_from_slice(&body);
            let mut reassembled = Vec::with_capacity(total);
            for part_idx in 0..layout.part_count {
                let part = layout
                    .assemble_part(part_idx, |chunk_idx| {
                        let start = (chunk_idx as usize) * stride;
                        let end = (start + stride).min(body.len());
                        Ok(body.get(start..end).unwrap_or_default().to_vec())
                    })
                    .unwrap();
                reassembled.extend_from_slice(&part);
            }
            assert_eq!(reassembled, expected);
        },
    );
}

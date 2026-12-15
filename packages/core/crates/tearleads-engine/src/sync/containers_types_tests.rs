use super::{iso_timestamp_is_strictly_newer, parse_iso8601_utc_nanos};

#[test]
fn parse_iso8601_validates_calendar_leap_days_signs_and_fractions() {
    assert!(parse_iso8601_utc_nanos("2024-02-29T23:59:59.123456789123Z").is_some());
    assert_eq!(parse_iso8601_utc_nanos("2026-02-29T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-02-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-01T+1:00:00Z"), None);
    assert_eq!(
        parse_iso8601_utc_nanos("2026-04-01T02:00:01+02:00"),
        parse_iso8601_utc_nanos("2026-04-01T00:00:01.000Z")
    );
    assert!(!iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.000Z",
        "2026-04-01T02:00:01+02:00"
    ));
    assert!(iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.001Z",
        "2026-04-01T00:00:01Z"
    ));
    assert!(iso_timestamp_is_strictly_newer("not-iso-b", "not-iso-a"));
}

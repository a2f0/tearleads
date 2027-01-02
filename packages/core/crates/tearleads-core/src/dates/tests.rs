use super::{
    add_days_iso, add_months_anchored_iso, days_in_month, diff_days_iso, end_of_week_iso,
    format_epoch_ms_iso, format_ymd_iso, is_valid_iso_calendar_date, parse_iso_ymd,
    start_of_week_iso, unix_days_to_ymd, weekday_utc, ymd_to_unix_days,
};

#[test]
fn days_count_through_the_calendar_in_both_directions() {
    // Walks the calendar one day at a time, from before year 0 until after 2400.
    let (mut year, mut month, mut day) = (-401, 1, 1);
    let first = ymd_to_unix_days(year, month, day);
    for days in first..=ymd_to_unix_days(2401, 12, 31) {
        assert_eq!(ymd_to_unix_days(year, month, day), days);
        assert_eq!(unix_days_to_ymd(days), (year, month, day));
        day += 1;
        if day > days_in_month(year, month) {
            (month, day) = (month + 1, 1);
        }
        if month > 12 {
            (year, month) = (year + 1, 1);
        }
    }
    assert_eq!(unix_days_to_ymd(0), (1970, 1, 1));
    assert_eq!(unix_days_to_ymd(20_454), (2026, 1, 1));
}

#[test]
fn months_have_their_days_and_leap_years_one_more() {
    let days = |year| {
        (1..=12)
            .map(|month| days_in_month(year, month))
            .sum::<u32>()
    };
    for (year, total) in [
        (1900, 365),
        (2000, 366),
        (2023, 365),
        (2024, 366),
        (0, 366),
        (-4, 366),
        (-100, 365),
    ] {
        assert_eq!(days(year), total, "{year}");
    }
    assert_eq!((days_in_month(2024, 2), days_in_month(2023, 2)), (29, 28));
    assert_eq!((days_in_month(2024, 0), days_in_month(2024, 13)), (0, 0));
}

#[test]
fn every_number_of_days_gives_a_real_date() {
    for days in [i64::MIN, i64::MIN + 1, i64::MAX - 719_468, i64::MAX] {
        let (_, month, day) = unix_days_to_ymd(days);
        assert!(
            (1..=12).contains(&month) && (1..=31).contains(&day),
            "{days}"
        );
    }
    assert_eq!(
        unix_days_to_ymd(i64::MAX - 719_468),
        unix_days_to_ymd(i64::MAX)
    );
}

#[test]
fn years_too_far_away_give_the_first_or_the_last_day() {
    for (month, day) in [(1, 1), (2, 29), (3, 1), (12, 31)] {
        for year in [i64::MAX, i64::MAX - 1, 100_000_000_000_000_000] {
            assert!(ymd_to_unix_days(year, month, day) > i64::MAX - 1_000_000);
        }
        for year in [i64::MIN, i64::MIN + 1, -100_000_000_000_000_000] {
            assert_eq!(ymd_to_unix_days(year, month, day), i64::MIN);
        }
    }
}

#[test]
fn only_strict_dates_parse() {
    assert_eq!(parse_iso_ymd("2024-02-29"), Some((2024, 2, 29)));
    assert_eq!(parse_iso_ymd("0001-01-01"), Some((1, 1, 1)));
    assert_eq!(parse_iso_ymd("9999-12-31"), Some((9999, 12, 31)));
    for refused in [
        "",
        "2024-02-30",
        "2023-02-29",
        "2024-00-10",
        "2024-13-01",
        "2024-01-00",
        "0000-01-01",
        "+123-01-01",
        "2024-+1-+5",
        "2024/01/01",
        "2024-1-01",
        "2024-01-011",
        " 2024-01-01",
    ] {
        assert!(!is_valid_iso_calendar_date(refused), "{refused}");
        // What isn't a date stays as it is, and has no weekday or distance.
        assert_eq!(add_days_iso(refused, 1), refused);
        assert_eq!(add_months_anchored_iso(refused, 1), refused);
        assert_eq!(weekday_utc(refused), 0);
        assert_eq!(diff_days_iso(refused, "2024-01-01"), 0);
        assert_eq!(diff_days_iso("2024-01-01", refused), 0);
    }
}

#[test]
fn shifts_keep_to_the_calendar() {
    assert_eq!(add_days_iso("2024-02-28", 2), "2024-03-01");
    assert_eq!(add_days_iso("2024-01-01", -1), "2023-12-31");
    assert_eq!(add_days_iso("9999-12-31", 1), "10000-01-01");
    assert_eq!(add_days_iso("0001-01-01", -1), "0000-12-31");
    assert_eq!(add_days_iso("0001-01-01", -367), "-0001-12-31");
    assert_eq!(format_ymd_iso(-12, 3, 4), "-0012-03-04");
    assert_eq!(add_months_anchored_iso("2026-01-31", 1), "2026-02-28");
    assert_eq!(add_months_anchored_iso("2026-01-31", 2), "2026-03-31");
    assert_eq!(add_months_anchored_iso("2024-02-29", 12), "2025-02-28");
    assert_eq!(add_months_anchored_iso("2026-01-15", -1), "2025-12-15");
    assert_eq!(diff_days_iso("2024-02-28", "2024-03-01"), 2);
    assert_eq!(diff_days_iso("2024-03-01", "2023-03-01"), -366);
}

#[test]
fn weeks_start_on_the_chosen_day() {
    // 2026-04-01 is a Wednesday.
    assert_eq!(weekday_utc("2026-04-01"), 3);
    assert_eq!(weekday_utc("1969-12-28"), 0);
    assert_eq!(start_of_week_iso("2026-04-01", 0), "2026-03-29");
    assert_eq!(start_of_week_iso("2026-04-01", 1), "2026-03-30");
    assert_eq!(start_of_week_iso("2026-03-29", 1), "2026-03-23");
    assert_eq!(start_of_week_iso("2026-03-29", 0), "2026-03-29");
    assert_eq!(end_of_week_iso("2026-04-01", 0), "2026-04-04");
    assert_eq!(end_of_week_iso("2026-04-01", 1), "2026-04-05");
}

#[test]
fn timestamps_are_written_as_javascript_writes_them() {
    let written = [
        (0, "1970-01-01T00:00:00.000Z"),
        (86_399_999, "1970-01-01T23:59:59.999Z"),
        (1_700_000_000_123, "2023-11-14T22:13:20.123Z"),
        (1_709_164_800_123, "2024-02-29T00:00:00.123Z"),
        (1_768_480_496_789, "2026-01-15T12:34:56.789Z"),
        (253_402_300_799_999, "9999-12-31T23:59:59.999Z"),
    ];
    assert_eq!(
        written.map(|(ms, _)| format_epoch_ms_iso(ms)),
        written.map(|(_, text)| text)
    );
}

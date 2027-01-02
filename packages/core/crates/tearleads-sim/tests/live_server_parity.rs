//! Runs the same user actions against [`tearleads_sim::SimServer`] and against
//! the real API, and compares how each request was answered and what every
//! device shows. A simulator that answers differently would prove nothing.
//!
//! The comparison needs a running API, so it is `#[ignore]`d. Run it with
//! `bun run test:rust-live-api`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::print_stderr,
    unused_crate_dependencies
)]

#[path = "live-server-parity/script.rs"]
mod script;

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, PortError};
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_sim::{AppApi, AppWorld, RequestMark, RequestSession, SimError};

use script::{DEVICES, Recorded, Run, script};

/// What differs between two runs of one script, one line per difference.
fn differences(simulated: &[Recorded], real: &[Recorded]) -> Vec<String> {
    assert_eq!(simulated.len(), real.len(), "one of the runs ended early");
    let mut found = Vec::new();
    for (sim, real) in simulated.iter().zip(real) {
        let step = &sim.step;
        if sim.refusal != real.refusal {
            let (sim, real) = (&sim.refusal, &real.refusal);
            found.push(format!(
                "{step}\n  refusal: simulated {sim:?}, real {real:?}"
            ));
        }
        for device in DEVICES {
            let (sim, real) = (&sim.devices[device], &real.devices[device]);
            if sim.answers != real.answers {
                let (sim, real) = (&sim.answers, &real.answers);
                found.push(format!(
                    "{step}\n  {device} answers\n    simulated {sim:?}\n    real      {real:?}"
                ));
            }
            for (what, sim, real) in [
                ("shows", &sim.screen, &real.screen),
                ("could not sync", &sim.errors, &real.errors),
            ] {
                if sim != real {
                    found.push(format!(
                        "{step}\n  {device} {what}\n    simulated {sim:?}\n    real      {real:?}"
                    ));
                }
            }
        }
    }
    found
}

fn now_ms() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    u64::try_from(now.as_millis()).unwrap()
}

fn live_api() -> AppApi {
    let origin = std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN; run `bun run test:rust-live-api`");
    let config = NativeHttpConfig::new(&origin).unwrap();
    AppApi::at(&origin, move || {
        let port = NativeHttpPort::new(config.clone())
            .map_err(|error| PortError::Io(error.to_string()))?;
        Ok(Box::new(port) as Box<dyn HttpPort>)
    })
}

#[test]
fn a_script_gives_the_same_run_twice() -> Result<(), SimError> {
    let steps = script(1, 4);
    let run = || Run::record(1, 1_775_000_000_000, &AppApi::simulated(), &steps);
    let (first, second) = (run()?, run()?);
    assert_eq!(first.len(), steps.len() + 1);
    assert_eq!(differences(&first, &second), Vec::<String>::new());
    let file = "file file-3.txt: Some(\"file-3.txt\")";
    for device in DEVICES {
        let screen = &first.last().unwrap().devices[device].screen;
        assert!(screen.iter().any(|line| line.ends_with(file)), "{screen:?}");
    }

    // The comparison sees a code, a missing answer, a refusal, a screen, and an
    // error.
    for change in [
        |run: &mut Recorded| run.devices.get_mut("phone").unwrap().answers[0].2 = Some("x".into()),
        |run: &mut Recorded| drop(run.devices.get_mut("laptop").unwrap().answers.pop()),
        |run: &mut Recorded| run.refusal = Some("no".into()),
        |run: &mut Recorded| drop(run.devices.get_mut("phone").unwrap().screen.pop()),
        |run: &mut Recorded| run.devices.get_mut("phone").unwrap().errors = vec!["x".into()],
    ] {
        let mut changed = second.clone();
        change(&mut changed[1]);
        assert_eq!(differences(&first, &changed).len(), 1);
    }
    Ok(())
}

/// How `api` answers requests that the app does not send.
fn refusals(start_ms: u64, api: &AppApi) -> Result<Vec<String>, SimError> {
    const NOBODY: &str = "00000000-0000-4000-8000-000000000001";
    const REGISTER: &str = "POST /auth/register";
    const SESSIONS: [RequestSession; 3] = [
        RequestSession::Own,
        RequestSession::Missing,
        RequestSession::Unknown,
    ];
    let mut world = AppWorld::register(0x77, &["laptop"], start_ms, api)?;
    let root = world.root_folder_id()?;
    let sent = world
        .server()?
        .requests
        .since(RequestMark::default(), "laptop");
    let registration = sent.iter().find(|sent| sent.route == REGISTER);
    let registration = serde_json::from_slice(&registration.unwrap().body).unwrap();
    let mark = world.mark_requests()?;
    let get = |path: String| (HttpMethod::Get, path, Value::Null);
    let post = |path: String, body: Value| (HttpMethod::Post, path, body);
    let asked = [
        get(format!("/containers/{NOBODY}/kek-log")),
        get(format!("/documents/{NOBODY}/attachments")),
        get(format!("/documents/{NOBODY}/dek-log")),
        get(format!("/documents/{NOBODY}/purge")),
        get(format!("/blobs/{NOBODY}/download")),
        get(format!("/containers/{root}/kek-log")),
        get("/auth/device-states/me".to_owned()),
        post(format!("/documents/{NOBODY}/sync"), json!({})),
        post(format!("/documents/{NOBODY}/link"), json!({})),
        post(format!("/containers/{root}/move"), json!({})),
        post("/containers/parent-lanes/query".to_owned(), json!({})),
        post(
            "/auth/challenge".to_owned(),
            json!({ "fingerprint": "0".repeat(64) }),
        ),
        post("/auth/challenge".to_owned(), json!({})),
        post("/auth/verify".to_owned(), json!({})),
        post("/auth/register".to_owned(), json!({})),
        // The same user again, as after an answer that got lost.
        post("/auth/register".to_owned(), registration),
    ];
    let device = world.device("laptop")?;
    for (method, path, body) in &asked {
        for session in SESSIONS {
            device.send_request(*method, path, body, session)?;
        }
    }
    let answers = world.server()?.requests.since(mark, "laptop");
    let refused = answers
        .iter()
        .zip(SESSIONS.iter().cycle())
        .map(|(answer, session)| {
            let (route, outcome, code) = (&answer.route, answer.outcome, &answer.code);
            format!("{route}, {session:?}: {outcome:?} {code:?}")
        })
        .collect();
    Ok(refused)
}

/// The same without a real API, as it answered when this was written.
#[test]
fn the_simulator_refuses_what_an_app_does_not_send() -> Result<(), SimError> {
    let refused = refusals(1_775_000_000_000, &AppApi::simulated())?;
    let ending = |answer: &String, ending: &str| answer.ends_with(ending);
    let statuses = [
        404, 404, 404, 404, 404, 200, 400, 400, 400, 400, 400, 404, 400, 400, 400, 409,
    ];
    assert_eq!(refused.len(), 3 * statuses.len());
    for (index, (answers, status)) in refused.chunks(3).zip(statuses).enumerate() {
        let [own, missing, unknown] = answers else {
            unreachable!("chunks of three")
        };
        assert!(own.contains(&format!("Own: Answered({status})")), "{own}");
        // The last five need no session.
        if index < 11 {
            assert!(ending(missing, "Answered(401) None"), "{missing}");
            let expired = "Answered(401) Some(\"session_refresh_required\")";
            assert!(ending(unknown, expired), "{unknown}");
        } else {
            let answer = format!("Answered({status}) None");
            assert!(ending(missing, &answer), "{missing}");
            assert!(ending(unknown, &answer), "{unknown}");
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_refuses_like_the_simulator() -> Result<(), SimError> {
    let start_ms = now_ms();
    let simulated = refusals(start_ms, &AppApi::simulated())?;
    assert_eq!(simulated, refusals(start_ms, &live_api())?);
    Ok(())
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_answers_like_the_simulator() -> Result<(), SimError> {
    let start_ms = now_ms();
    let mut found = Vec::new();
    // Each run is a user of its own, so they do not wait for each other.
    std::thread::scope(|scope| {
        let runs: Vec<_> = (1..=3)
            .map(|seed| {
                let run = move |api: AppApi| Run::record(seed, start_ms, &api, &script(seed, 12));
                let simulated = scope.spawn(move || run(AppApi::simulated()));
                (seed, simulated, scope.spawn(move || run(live_api())))
            })
            .collect();
        for (seed, simulated, real) in runs {
            let (simulated, real) = (simulated.join().unwrap()?, real.join().unwrap()?);
            for difference in differences(&simulated, &real) {
                found.push(format!("seed {seed}, {difference}"));
            }
        }
        Ok::<_, SimError>(())
    })?;
    assert!(
        found.is_empty(),
        "{} differences\n{}",
        found.len(),
        found.join("\n")
    );
    Ok(())
}

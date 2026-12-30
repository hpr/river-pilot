use std::{sync::atomic::Ordering, time::Duration};

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use river_pilot_net::{
    Connections, EndpointId, RelayUrl, SecretKey,
    settings::{Lookup, Relays},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    app::Core,
    config::HOSTED_RELAYS,
    phone_endpoint::needs,
    relay_access::{
        Access, FILE, Held, REQUEST_LIMIT, TEST_ACCESS, TEST_OVERRIDE, answer, applies, hold, keep,
        look_again, registered, reset_for_test, resume, settles, usable,
    },
    share_byo_tests::{MockResp, MockServer, RecordedReq},
};

const OURS: &str = "https://us.relay.example.com/";
/// Hosted too, in a [`World`].
const OURS_TOO: &str = "https://eu.relay.example.com/";
const THEIRS: &str = "https://relay.example.org/";
/// Stands in for n0's relays, and answers for the relays it is asked about.
pub(crate) static PUBLIC: parking_lot::Mutex<Option<Public>> = parking_lot::Mutex::new(None);
type Answers = Box<dyn Fn(&[RelayUrl]) -> (bool, Duration) + Send>;
pub(crate) struct Public {
    pub(crate) relays: Relays,
    /// Whether one of these relays answers, and after how long.
    pub(crate) answers: Answers,
}
pub(crate) fn stand_in(relays: &[RelayUrl]) -> Option<(bool, Duration)> {
    let public = PUBLIC.lock();
    public.as_ref().map(|public| (public.answers)(relays))
}
/// A pass as the service makes them.
pub(crate) const PASS: &str = "00000000000000000000000000000000000000000000000000000000000000aa";

/// The service, with a pass for each code.
pub(crate) fn gives_passes(request: &RecordedReq) -> MockResp {
    match request.method.as_str() {
        "POST" => MockResp::json(201, json!({"pass": PASS, "expires_at_ms": 1})),
        _ => MockResp::empty(204),
    }
}

/// A computer whose build names `service`, a stand-in, as where to register for
/// `OURS`. Its endpoint is told what to serve, but never runs.
struct Computer {
    service: MockServer,
    core: Core,
    /// What an open Settings page is told.
    told: std::sync::Arc<Told>,
    root: tempfile::TempDir,
    _guard: crate::phones::PhoneTestGuard,
}

#[derive(Default)]
struct Told(parking_lot::Mutex<Value>);

impl crate::app::Events for Told {
    fn emit(&self, name: &str, payload: Value) -> Result<()> {
        if name == "river-pilot-phones" {
            *self.0.lock() = payload;
        }
        Ok(())
    }
}

impl Computer {
    async fn new() -> Result<Self> {
        let guard = crate::phones::lock_for_test().await;
        reset_for_test();
        let root = tempfile::tempdir()?;
        let told = std::sync::Arc::new(Told::default());
        let core = crate::projector_tests::core_with(root.path(), told.clone())?;
        crate::phones::own_core_for_test(&core);
        let service = MockServer::start(|_| MockResp::empty(204)).await;
        *TEST_ACCESS.lock() = Some(Access {
            url: service.base_url.clone(),
            relays: vec![OURS.parse()?],
        });
        Ok(Self {
            service,
            core,
            told,
            root,
            _guard: guard,
        })
    }

    /// Its connection key, made as its endpoint first starts.
    fn id(&self) -> Result<String> {
        let key = crate::iroh_key::load_or_create(&self.core.state.root, &self.core.state.host)?;
        Ok(SecretKey::from_bytes(key.bytes()).public().to_string())
    }

    fn choose(&self, connections: Connections) {
        self.core.state.config.lock().connections = Some(connections);
        crate::phones::configure(&self.core);
    }

    /// Runs what registers this computer, until the test ends.
    fn runs(&self) -> tokio::task::AbortHandle {
        let kept = tokio::spawn(keep(self.core.clone())).abort_handle();
        crate::phones::track_test_task(kept.clone());
        kept
    }

    /// As a new process does, up to where its endpoint would start.
    async fn starts_again(&self) {
        crate::relay_access::forget_admission_for_test();
        crate::phones::configure(&self.core);
        resume(&self.core).await;
    }

    /// As if its endpoint ran with the settings of now.
    fn serves(&self) {
        let ready = crate::phone_endpoint::test_publish_team_ready_relays;
        ready(&self.core, false, &[], &mut Vec::new());
    }

    /// Waits for `there`, and has its endpoint come up after each restart, as a
    /// real one does.
    async fn stays_up_until(&self, there: impl Fn() -> bool) -> bool {
        comes(|| {
            self.serves();
            there()
        })
        .await
    }

    fn answers(&self, status: u16) {
        self.service.set_handler(move |_| MockResp::empty(status));
    }

    fn methods(&self) -> Vec<String> {
        let requests = self.service.requests();
        requests.into_iter().map(|request| request.method).collect()
    }

    /// Waits for these requests, and that its endpoint then uses `relays`.
    async fn until(&self, methods: &[&str], relays: &Relays) -> Result<()> {
        let there = || self.methods() == methods && uses().as_ref() == Some(relays);
        let came = comes(there).await;
        // Nothing more follows, however often it looks.
        for _ in 0..5 {
            look_again();
            real_time(Duration::from_millis(40)).await;
        }
        anyhow::ensure!(
            came && there(),
            "expected {methods:?} and {relays:?}, got {:?} and {:?}",
            self.methods(),
            uses()
        );
        Ok(())
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        *PUBLIC.lock() = None;
        reset_for_test();
    }
}

/// Why Settings says it is without the hosted relays, if it says so.
fn without() -> Value {
    crate::relay_access::status(false).map_or(Value::Null, |status| status["without"].clone())
}

/// Lets real time pass. A paused clock stands still meanwhile: tokio moves it
/// only while no such task runs. So a request has all the time it takes.
async fn real_time(time: Duration) {
    let slept = tokio::task::spawn_blocking(move || std::thread::sleep(time));
    slept.await.unwrap();
}

/// Waits in real time until it is so, for a while: whether it was.
async fn comes(there: impl Fn() -> bool) -> bool {
    let limit = std::time::Instant::now() + Duration::from_secs(20);
    while !there() && std::time::Instant::now() < limit {
        real_time(Duration::from_millis(5)).await;
    }
    there()
}

/// The relays its endpoint is told to use.
fn uses() -> Option<Relays> {
    needs().map(|needs| needs.settings.relays)
}

/// Of the settings its endpoint is told to use, or that wait.
fn revision() -> u64 {
    crate::phone_endpoint::snapshot().1
}

fn on(relays: Relays) -> Connections {
    Connections {
        phones: Some(true),
        relays,
        lookup: Some(Lookup::Public),
        ..Connections::default()
    }
}

/// `saved` as everything reads it.
fn read(saved: Connections) -> Connections {
    let config = crate::config::Config {
        connections: Some(saved),
        ..Default::default()
    };
    crate::relay_access::read(&config).unwrap()
}

fn ours() -> Relays {
    Relays::custom(&[OURS]).unwrap()
}

fn pair_a_phone() -> String {
    let id = SecretKey::generate().public().to_string();
    crate::phones::transports().register(&format!("phone {id}"), &id);
    id
}

/// The rule of `AGENTS.md`, "Telemetry": no request at all from a computer on
/// other relays, nor from a build that names no address.
#[tokio::test(flavor = "multi_thread")]
async fn other_relays_and_other_builds_ask_for_nothing() -> Result<()> {
    let computer = Computer::new().await?;
    pair_a_phone();
    let kept = computer.runs();
    for relays in [Relays::Public, Relays::None, Relays::custom(&[THEIRS])?] {
        computer.choose(on(relays.clone()));
        assert!(
            !applies(&computer.core) && !hold().await.has_pass(),
            "nor a pass"
        );
        computer.until(&[], &relays).await?;
    }
    assert!(
        !crate::iroh_key::path(computer.root.path()).exists(),
        "nor is a key made"
    );
    kept.abort();
    *TEST_ACCESS.lock() = None;
    computer.id()?;
    resume(&computer.core).await;
    keep(computer.core.clone()).await;
    assert!(!applies(&computer.core));
    computer.choose(on(ours()));
    computer.until(&[], &ours()).await?;
    assert!(!computer.root.path().join(FILE).exists());
    Ok(())
}

fn verify(request: &RecordedReq, computer: &str) -> Result<()> {
    let header = |name: &str| -> Result<&str> {
        let found = (request.headers.iter()).find(|(key, _)| key.eq_ignore_ascii_case(name));
        found.map(|(_, value)| value.as_str()).context("a header")
    };
    assert_eq!(header("X-River-Pilot-Relay-Endpoint")?, computer);
    let path = match request.method.as_str() {
        "POST" => "/river-pilot/v1/relay/passes",
        _ => "/river-pilot/v1/relay/registration",
    };
    assert_eq!(request.path, path);
    let text = format!(
        "river-pilot-relay-v1\n{}\n{}\n{}\n{}",
        request.method,
        request.path,
        hex::encode(Sha256::digest(&request.body)),
        header("X-River-Pilot-Relay-Signed-At")?,
    );
    let signature = URL_SAFE_NO_PAD.decode(header("X-River-Pilot-Relay-Signature")?)?;
    computer.parse::<EndpointId>()?.verify(
        text.as_bytes(),
        &river_pilot_net::iroh::Signature::from_bytes(&signature[..].try_into()?),
    )?;
    Ok(())
}

fn devices(request: &RecordedReq) -> Result<Value> {
    Ok(serde_json::from_slice(&request.body)?)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_registers_exactly_its_phones_and_linked_computers() -> Result<()> {
    let computer = Computer::new().await?;
    let id = computer.id()?;
    let phone = pair_a_phone();
    let kept = computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;

    // Another start takes that up, and asks for nothing.
    kept.abort();
    computer.starts_again().await;
    assert_eq!(uses(), Some(ours()));
    computer.runs();
    computer.until(&["PUT"], &ours()).await?;

    let linked = SecretKey::generate().public();
    crate::ssh_iroh::allowed().insert(linked);
    look_again();
    computer.until(&["PUT", "PUT"], &ours()).await?;
    let requests = computer.service.requests();
    let mut both = [phone.clone(), linked.to_string()];
    both.sort_unstable();
    assert_eq!(devices(&requests[0])?, json!({ "devices": [phone] }));
    assert_eq!(devices(&requests[1])?, json!({ "devices": both }));
    verify(&requests[1], &id)?;

    // What is kept names nobody.
    let kept = fs_err::read_to_string(computer.root.path().join(FILE))?;
    for id in both.iter().chain([&id]) {
        assert!(!kept.contains(id), "{kept}");
    }
    Ok(())
}

/// One that ran out, is from the future, another key's, damaged or readable by
/// others counts for nothing: the endpoint starts on n0's relays, and this
/// computer registers again.
#[tokio::test(flavor = "multi_thread")]
async fn a_registration_that_may_not_hold_is_made_again() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    let path = computer.root.path().join(FILE);
    let mut puts = vec!["PUT"];
    let kept = computer.runs();
    computer.choose(on(ours()));
    computer.until(&puts, &ours()).await?;
    kept.abort();
    let good = fs_err::read_to_string(&path)?;
    let saved: Value = serde_json::from_str(&good)?;
    let at = saved["at"].as_i64().context("a time")?;
    let day = 24 * 60 * 60 * 1000;
    let with = |key: &str, value: Value| {
        let mut other = saved.clone();
        other[key] = value;
        other.to_string()
    };
    for (what, text) in [
        ("too old", with("at", json!(at - 6 * day))),
        ("from the future", with("at", json!(at + day))),
        ("another key's", with("computer", json!("0".repeat(64)))),
        ("damaged", "{".to_owned()),
        #[cfg(unix)]
        ("readable by others", good.clone()),
    ] {
        fs_err::remove_file(&path)?;
        crate::private_file::write(&path, text.as_bytes(), "test")?;
        #[cfg(unix)]
        if what == "readable by others" {
            use std::os::unix::fs::PermissionsExt;
            fs_err::set_permissions(&path, std::fs::Permissions::from_mode(0o644))?;
        }
        computer.starts_again().await;
        assert_eq!(uses(), Some(Relays::Public), "{what}");
        puts.push("PUT");
        let kept = computer.runs();
        computer.until(&puts, &ours()).await.context(what)?;
        kept.abort();
    }
    Ok(())
}

/// The service raises an alert when computers repeat refused requests.
#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_is_not_registered_uses_n0_and_does_not_insist() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.choose(on(ours()));
    computer.answers(503);
    computer.runs();
    let mut puts = vec!["PUT"];
    computer.until(&puts, &Relays::Public).await?;
    for status in [429, 403, 400, 401] {
        computer.answers(status);
        // Another list, so that the wait before does not hold this one up.
        pair_a_phone();
        puts.push("PUT");
        computer.until(&puts, &Relays::Public).await?;
    }
    computer.answers(204);
    pair_a_phone();
    puts.push("PUT");
    computer.until(&puts, &ours()).await?;

    // A registration holds while the service is away, but not once it refuses.
    computer.answers(503);
    pair_a_phone();
    puts.push("PUT");
    computer.until(&puts, &ours()).await?;
    computer.answers(403);
    pair_a_phone();
    puts.push("PUT");
    computer.until(&puts, &Relays::Public).await?;
    Ok(())
}

/// Rather than cut anyone off, such a computer stays on n0's relays, or goes
/// back to them.
#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_cannot_register_everyone_uses_n0() -> Result<()> {
    let computer = Computer::new().await?;
    let id = computer.id()?;
    for _ in 0..20 {
        pair_a_phone();
    }
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    let one_more = pair_a_phone();
    computer.until(&["PUT", "DELETE"], &Relays::Public).await?;
    verify(&computer.service.requests()[1], &id)?;
    crate::phones::transports().forget(&format!("phone {one_more}"));
    computer.until(&["PUT", "DELETE", "PUT"], &ours()).await?;

    // Teammates are not registered either.
    let sharing = Some(true);
    computer.core.state.config.lock().team_sharing.iroh_enabled = sharing;
    computer.choose(on(ours()));
    assert!(needs().is_some_and(|needs| needs.team));
    let requests = ["PUT", "DELETE", "PUT", "DELETE"];
    computer.until(&requests, &Relays::Public).await
}

/// So choosing the hosted relays is one change, and leaves nothing behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_lookup_that_is_not_set_is_public_with_the_hosted_relays() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.runs();
    let mixed = Relays::custom(&[THEIRS, OURS])?;
    let set = Some(Lookup::Public);
    let theirs = Relays::custom(&[THEIRS])?;
    for (saved, relays, used) in [
        (None, ours(), Lookup::Public),
        (None, theirs.clone(), Lookup::None),
        (None, mixed, Lookup::Public),
        (None, Relays::None, Lookup::None),
        (Some(Lookup::None), ours(), Lookup::None),
        // One that is set stays, whatever is chosen and left again.
        (set.clone(), theirs.clone(), Lookup::Public),
        (set.clone(), ours(), Lookup::Public),
        (set, theirs, Lookup::Public),
    ] {
        computer.choose(Connections {
            lookup: saved.clone(),
            ..on(relays.clone())
        });
        let told = || needs().map(|needs| (needs.settings.relays.clone(), needs.settings.lookup()));
        let expected = Some((relays.clone(), used));
        assert!(
            comes(|| told() == expected).await,
            "{relays:?}: {:?}",
            told()
        );
        let config = computer.core.state.config.lock().connections.clone();
        assert_eq!(
            config.unwrap().lookup,
            saved,
            "{relays:?}: it is never saved"
        );
    }
    Ok(())
}

/// It says what was decided last, so nothing while a request is under way.
#[tokio::test]
async fn settings_say_why_a_computer_is_without_the_hosted_relays() -> Result<()> {
    let computer = Computer::new().await?;
    let nothing = Value::Null;
    tokio::time::pause();
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&[], &Relays::Public).await?;
    assert_eq!(without(), nothing, "it has no key yet, so it asked nobody");
    computer.id()?;
    computer.choose(on(Relays::Public));
    computer.until(&[], &Relays::Public).await?;
    assert_eq!(without(), nothing, "they are not chosen");

    let answers = |from| computer.service.answers_from.send_replace(from);
    computer.answers(503);
    answers(usize::MAX);
    computer.choose(on(ours()));
    computer.until(&["PUT"], &Relays::Public).await?;
    assert_eq!(without(), nothing, "the service has not answered yet");
    answers(0);
    // Its endpoint stays as it is, so only this tells an open page.
    let told = || computer.told.0.lock()["hosted"]["without"].clone();
    assert!(comes(|| told() == "unregistered").await, "{}", told());

    let code = crate::phones::offers().open()?;
    assert_eq!(without(), "unregistered", "a code changes nothing about it");
    crate::phones::offers().cancel(&code.id);
    let making = Held::new(None);
    computer.answers(204);
    pair_a_phone();
    computer.until(&["PUT", "PUT"], &Relays::Public).await?;
    assert_eq!(without(), nothing, "it only waits for a code to be made");
    let code = crate::phones::offers().open()?;
    drop(making);
    computer.until(&["PUT", "PUT"], &Relays::Public).await?;
    assert_eq!(without(), nothing, "and then for it to end");
    crate::phones::offers().cancel(&code.id);
    tokio::time::sleep(Duration::from_secs(6)).await;
    computer.until(&["PUT", "PUT"], &ours()).await?;
    assert_eq!(without(), nothing, "it uses them");

    let mut more: Vec<_> = (0..20).map(|_| pair_a_phone()).collect();
    look_again();
    assert!(comes(|| told() == "devices").await, "{}", told());
    let forget = |phone: String| crate::phones::transports().forget(&format!("phone {phone}"));
    answers(usize::MAX);
    let asked = computer.methods().len();
    forget(more.pop().unwrap());
    look_again();
    assert!(comes(|| computer.methods().len() > asked).await);
    assert_eq!(without(), "devices", "until the service has answered");
    answers(0);
    assert!(comes(|| uses() == Some(ours()) && told().is_null()).await);

    computer.core.state.config.lock().team_sharing.iroh_enabled = Some(true);
    computer.choose(on(ours()));
    assert!(comes(|| told() == "team").await, "{}", told());
    let shown = || crate::phones::status(&computer.core).unwrap()["hosted"].clone();
    assert_eq!(
        shown(),
        json!({"relays": [OURS], "chosen": false, "without": "team"})
    );
    *TEST_ACCESS.lock() = None;
    assert_eq!(shown(), nothing, "this build has none");
    Ok(())
}

/// Saves `relays` as a window does, with phones on.
async fn picks(computer: &Computer, relays: Value) -> Result<()> {
    let patch = json!({"connections": {"phones": true, "relays": relays}});
    crate::config::patch(&computer.core, patch).await
}

/// What the choice is here: the saved settings as everything reads them.
fn picked(computer: &Computer) -> Connections {
    crate::relay_access::read(&computer.core.state.config.lock()).unwrap()
}

fn reload(computer: &Computer) {
    let config = crate::config::file_for(&computer.core);
    crate::config::reload_at(&computer.core, &config);
}

/// Another build does not know the choice, or has no such relays. It finds public
/// relays and their lookup, and works.
#[tokio::test(flavor = "multi_thread")]
async fn the_choice_of_hosted_relays_is_public_ones_to_other_builds() -> Result<()> {
    let computer = Computer::new().await?;
    let connections = crate::config::connections_path(&crate::config::file_for(&computer.core));
    let chosen = || computer.core.state.config.lock().hosted_relays;
    computer.id()?;
    computer.runs();

    picks(&computer, json!("hosted")).await?;
    assert!(chosen());
    let saved = fs_err::read_to_string(&connections)?;
    assert!(saved.lines().any(|line| line == HOSTED_RELAYS), "{saved}");
    assert!(!saved.contains("lookup") && !saved.contains("example.com"));
    computer.until(&["PUT"], &ours()).await?;
    assert_eq!(picked(&computer).lookup(), Lookup::Public);

    // A later build has other ones.
    let access = |relays: &[&str]| Access {
        url: computer.service.base_url.clone(),
        relays: relays.iter().map(|relay| relay.parse().unwrap()).collect(),
    };
    *TEST_ACCESS.lock() = Some(access(&[OURS_TOO, OURS]));
    let both = Relays::custom(&[OURS_TOO, OURS])?;
    assert_eq!(picked(&computer).relays, both);

    // One has none, and offers no such choice.
    *TEST_ACCESS.lock() = None;
    reload(&computer);
    let plain = picked(&computer);
    assert_eq!(
        (&plain.relays, plain.lookup()),
        (&Relays::Public, Lookup::Public)
    );
    assert_eq!(uses(), Some(Relays::Public));
    assert!(crate::relay_access::status(chosen()).is_none());
    assert!(picks(&computer, json!("hosted")).await.is_err());
    *TEST_ACCESS.lock() = Some(access(&[OURS]));
    reload(&computer);
    assert_eq!(picked(&computer).relays, ours(), "it is chosen here again");
    Ok(())
}

/// Any other choice takes it back, and a change that is refused changes nothing.
/// Everything that writes the file drops its comments and puts back only this one.
/// (The move from `phones.toml` does too, and writes only where there is no file.)
#[tokio::test(flavor = "multi_thread")]
async fn the_choice_of_hosted_relays_lasts_until_another_one() -> Result<()> {
    let computer = Computer::new().await?;
    let connections = crate::config::connections_path(&crate::config::file_for(&computer.core));
    let saved = || fs_err::read_to_string(&connections).unwrap();
    let chosen = || computer.core.state.config.lock().hosted_relays;
    let patch = |patch: Value| crate::config::patch(&computer.core, patch);
    let writers = [
        json!({"connections": {"port": 4000}}),
        // As a window from before Iroh turns phones off.
        json!({"phones": {"enabled": false}}),
    ];
    for relays in [json!("public"), json!("none"), json!([THEIRS]), Value::Null] {
        picks(&computer, json!("hosted")).await?;
        for writer in &writers {
            fs_err::write(&connections, format!("# Mine.\n{}", saved()))?;
            patch(writer.clone()).await?;
            assert!(chosen(), "{writer} is about something else");
            assert_eq!(saved().matches('#').count(), 1, "{}", saved());
        }
        for refused in [
            json!({"connections": {"relays": relays, "port": "no port"}}),
            // This one is refused only after that file was written.
            json!({"connections": {"relays": relays}, "noSuchSetting": true}),
        ] {
            assert!(patch(refused).await.is_err() && chosen());
        }
        picks(&computer, relays.clone()).await?;
        assert!(!chosen() && !saved().contains('#'), "{relays}: {}", saved());
    }
    for writer in writers {
        fs_err::write(&connections, "relays = \"public\" # Mine.\n")?;
        patch(writer).await?;
        assert!(!chosen() && !saved().contains('#'), "{}", saved());
    }
    Ok(())
}

/// Its own list names the same relays, so the endpoint stays as it is, and only
/// this tells an open window that the choice is another one now.
#[tokio::test(flavor = "multi_thread")]
async fn windows_hear_of_a_choice_that_moves_no_endpoint() -> Result<()> {
    let computer = Computer::new().await?;
    let told = || computer.told.0.lock()["hosted"]["chosen"].clone();
    let sent = || computer.core.state.config.lock().for_clients();
    computer.id()?;
    computer.runs();
    picks(&computer, json!([OURS])).await?;
    computer.until(&["PUT"], &ours()).await?;
    let before = revision();
    for (relays, chosen) in [(json!("hosted"), true), (json!([OURS]), false)] {
        picks(&computer, relays).await?;
        assert!(comes(|| told() == chosen).await, "{}", told());
        assert_eq!(sent()?["hostedRelays"], chosen);
    }
    assert_eq!(revision(), before, "it restarted");
    Ok(())
}

/// The file as the version of December 27 leaves it, which does not know the choice.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_by_an_older_version_takes_the_choice_back() -> Result<()> {
    let computer = Computer::new().await?;
    let connections = crate::config::connections_path(&crate::config::file_for(&computer.core));
    let public = r#"relays = "public""#;
    for (what, phones, relays, is_chosen) in [
        ("it only ran", true, HOSTED_RELAYS, true),
        ("another option", true, r#"relays = "none""#, false),
        ("another option, and public again", true, public, false),
        ("phones off", false, public, false),
        ("phones off and on", true, public, false),
    ] {
        let left = format!("phones = {phones}\n{relays}\nlisten = \"all\"\nport = 46024\n");
        fs_err::write(&connections, left)?;
        reload(&computer);
        assert_eq!(
            computer.core.state.config.lock().hosted_relays,
            is_chosen,
            "{what}"
        );
        assert_eq!(picked(&computer).relays == ours(), is_chosen, "{what}");
    }
    Ok(())
}

/// Its connection key is reset: the old one's failure says nothing about the new.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_key_has_not_failed_to_register_yet() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.answers(503);
    computer.runs();
    computer.choose(on(ours()));
    assert!(comes(|| without() == "unregistered").await, "{}", without());
    fs_err::remove_file(crate::iroh_key::path(&computer.core.state.root))?;
    look_again();
    assert!(comes(|| without().is_null()).await, "{}", without());
    Ok(())
}

/// Whatever relays it was on, and whatever else changes with them: the endpoint
/// stays as it is until the service has answered, and then restarts once. That
/// shows as a change that is being applied.
#[tokio::test]
async fn one_choice_of_relays_restarts_the_endpoint_once() -> Result<()> {
    let with = |relays: Relays, lookup: Option<Lookup>, port: u16| Connections {
        lookup,
        port,
        ..on(relays)
    };
    let theirs = Relays::custom(&["https://relay.example.org/"])?;
    let (public, lookup) = (Relays::Public, Some(Lookup::Public));
    for (before, lookup, port) in [
        (public.clone(), lookup.clone(), 4000),
        (public.clone(), None, 4000),
        (public.clone(), Some(Lookup::None), 4000),
        (public.clone(), lookup.clone(), 5000),
        (theirs, lookup.clone(), 4000),
        (Relays::None, lookup, 4000),
    ] {
        for registers in [true, false] {
            let computer = Computer::new().await?;
            computer.id()?;
            computer.answers(if registers { 204 } else { 403 });
            tokio::time::pause();
            computer.runs();
            let before = with(before.clone(), Some(Lookup::Public), 4000);
            computer.choose(before.clone());
            computer.until(&[], &before.relays).await?;
            computer.serves();
            let first = revision();
            let chosen = with(ours(), lookup.clone(), port);
            computer.service.answers_from.send_replace(usize::MAX);
            computer.choose(chosen.clone());
            computer.until(&["PUT"], &before.relays).await?;
            assert_eq!(needs().map(|needs| needs.settings), Some(before.clone()));
            assert_eq!(revision(), first + 1, "it shows");
            computer.service.answers_from.send_replace(0);
            let restarted = || {
                let now = usable(read(chosen.clone()));
                let restarts = u64::from(now != before);
                registered() == registers
                    && needs().map(|needs| needs.settings) == Some(now)
                    && revision() == first + restarts
            };
            let came = comes(restarted).await;
            let relays = if registers { ours() } else { public.clone() };
            computer.until(&["PUT"], &relays).await?;
            assert!(
                came && restarted(),
                "{before:?} to {lookup:?}, {port}, registers {registers}: {} restarts, {:?}",
                revision() - first,
                needs().map(|needs| needs.settings)
            );
            drop(computer);
            tokio::time::resume();
        }
    }
    Ok(())
}

/// Nor does a choice wait for the service if no endpoint runs: it may be what
/// lets one start.
#[tokio::test(flavor = "multi_thread")]
async fn a_choice_does_not_wait_without_an_endpoint() -> Result<()> {
    let computer = Computer::new().await?;
    computer.choose(on(Relays::None));
    let first = revision();
    let chosen = Connections {
        port: 5000,
        ..on(ours())
    };
    computer.choose(chosen.clone());
    assert_eq!(needs().map(|needs| needs.settings), Some(usable(chosen)));
    assert_eq!(revision(), first + 1);

    // Nor with one that serves nobody, and it does not show as a change.
    computer.choose(Connections {
        phones: Some(false),
        ..on(ours())
    });
    let (state, wanted, runs) = crate::phone_endpoint::snapshot();
    assert_eq!((needs(), wanted), (None, runs), "{state:?}");
    Ok(())
}

/// A choice in the last moment before the next attempt restarts the endpoint on
/// n0's relays. The attempt then waits again, or it would restart at once.
#[tokio::test]
async fn a_choice_just_before_the_next_attempt_puts_it_off() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.answers(503);
    computer.runs();
    tokio::time::pause();
    computer.choose(on(ours()));
    assert!(
        comes(|| !crate::relay_access::holds(&on(ours()))).await,
        "it has no answer"
    );
    computer.until(&["PUT"], &Relays::Public).await?;
    computer.answers(204);
    // The next attempt is due 30 seconds after the first.
    tokio::time::sleep(Duration::from_secs(28)).await;
    assert_eq!(computer.methods(), ["PUT"]);
    computer.serves();
    let first = revision();
    computer.choose(Connections {
        port: 5000,
        ..on(ours())
    });
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(revision(), first + 1, "one restart");
    assert_eq!(needs().map(|needs| needs.settings.port), Some(5000));
    computer.until(&["PUT"], &Relays::Public).await
}

/// Not even for a moment as it starts: what it was registered for no longer
/// covers everyone.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_takes_up_no_registration_that_leaves_someone_out() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    let kept = computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    kept.abort();
    for _ in 0..21 {
        pair_a_phone();
    }
    computer.starts_again().await;
    assert_eq!(uses(), Some(Relays::Public));
    Ok(())
}

/// `RIVER_PILOT_IROH_RELAYS` is for trying relays out. Under it the endpoint
/// keeps the settings it runs with when an edit does not go with it.
#[tokio::test(flavor = "multi_thread")]
async fn an_override_is_taken_at_its_word() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    let hosted = on(ours());
    assert_eq!(usable(hosted.clone()).relays, Relays::Public);
    TEST_OVERRIDE.store(true, Ordering::Release);
    assert_eq!(usable(hosted.clone()), hosted, "registered or not");

    computer.choose(hosted);
    computer.runs();
    computer.until(&["PUT"], &ours()).await?;
    // The edit reaches the file, but not the endpoint.
    computer.core.state.config.lock().connections = Some(on(Relays::Public));
    computer.until(&["PUT"], &ours()).await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_signs_off_once_when_it_stops() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    computer.choose(on(Relays::Public));
    computer.until(&["PUT", "DELETE"], &Relays::Public).await?;
    assert!(!computer.root.path().join(FILE).exists());

    // Phones off, and nothing else needs the endpoint.
    computer.choose(on(ours()));
    let mut requests = vec!["PUT", "DELETE", "PUT"];
    computer.until(&requests, &ours()).await?;
    computer.choose(Connections {
        phones: Some(false),
        ..on(ours())
    });
    requests.push("DELETE");
    tokio::time::timeout(Duration::from_secs(10), async {
        while computer.methods() != requests {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await?;
    assert_eq!(uses(), None);

    // After a reset the key is another or none: there is nothing it could sign
    // off, and none is made for it.
    computer.choose(on(ours()));
    requests.push("PUT");
    computer.until(&requests, &ours()).await?;
    crate::iroh_key::reset(computer.root.path())?;
    computer.choose(on(Relays::Public));
    computer.until(&requests, &Relays::Public).await?;
    assert!(!computer.root.path().join(FILE).exists());
    assert!(!crate::iroh_key::path(computer.root.path()).exists());

    computer.choose(on(ours()));
    computer.id()?;
    look_again();
    requests.push("PUT");
    computer.until(&requests, &ours()).await?;
    crate::iroh_key::reset(computer.root.path())?;
    computer.id()?;
    computer.choose(on(Relays::Public));
    computer.until(&requests, &Relays::Public).await?;
    assert!(!computer.root.path().join(FILE).exists());
    Ok(())
}

/// Also for the code that turns phones on for the first time: the computer
/// registers first, so that the link names the relays it then uses.
#[tokio::test(flavor = "multi_thread")]
async fn each_new_code_gets_a_pass_for_the_relay_this_computer_is_on() -> Result<()> {
    let computer = Computer::new().await?;
    computer.service.set_handler(gives_passes);
    let id = computer.id()?;
    computer.runs();
    computer.choose(on(ours()));
    let held = hold().await;
    assert!(held.has_pass() && hold().await.has_pass());
    computer.until(&["PUT", "POST", "POST"], &ours()).await?;
    for request in computer.service.requests() {
        verify(&request, &id)?;
    }

    let relays = [OURS.to_owned(), THEIRS.to_owned()];
    let passed = format!("{OURS}pass/{PASS}/");
    // As the settings may spell it.
    for home in [OURS, "https://US.relay.example.com:443"] {
        let linked = held.link(&relays, Some(home));
        assert_eq!(linked.relays, std::slice::from_ref(&passed));
        assert_eq!(linked.relay.as_deref(), Some(OURS));
        assert!(!linked.direct_only);
    }
    assert_eq!(held.link(&relays, Some(THEIRS)).relays, [THEIRS]);
    // Not connected, or to a relay from before the settings changed: the pass
    // goes with one relay only. It may yet connect to one that asks for it.
    for home in [None, Some("https://gone.example.com/")] {
        for (relays, direct_only) in [
            (&relays[..], true),
            (&relays[..1], true),
            (&relays[1..], false),
        ] {
            let linked = held.link(relays, home);
            assert_eq!(linked.relays, relays);
            assert_eq!((linked.direct_only, linked.relay), (direct_only, None));
        }
    }
    let without = Held::new(None);
    let linked = without.link(&relays, Some(OURS));
    assert_eq!(linked.relays, [OURS]);
    assert!(linked.direct_only && linked.relay.is_none());
    let linked = without.link(&relays, Some(THEIRS));
    assert_eq!(linked.relays, [THEIRS]);
    assert!(!linked.direct_only, "that one admits anyone");
    assert!(!without.link(&[], None).direct_only, "there is none to ask");
    let elsewhere = held.link(&relays[1..], Some(THEIRS));
    assert_eq!(elsewhere.relays, [THEIRS]);
    assert!(!elsewhere.direct_only && elsewhere.relay.is_none());
    Ok(())
}

/// The code comes all the same, and a request that hangs holds up neither it
/// nor the next one.
#[tokio::test]
async fn a_code_waits_three_seconds_for_a_pass_at_most() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    tokio::time::pause();
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    let start = tokio::time::Instant::now();
    let passed = || start.elapsed().as_millis();
    let odd = json!({"pass": "../aa", "expires_at_ms": 1});
    for answer in [
        MockResp::empty(503),
        MockResp::empty(429),
        MockResp::json(201, odd),
    ] {
        computer.service.set_handler(move |_| answer.clone());
        let code = tokio::spawn(hold());
        assert!(comes(|| code.is_finished()).await && !code.await?.has_pass());
    }
    assert_eq!(passed(), 0, "a refusal takes no time");
    computer.service.set_handler(gives_passes);
    computer.service.answers_from.send_replace(usize::MAX);
    let asked = computer.methods().len();
    let code = tokio::spawn(hold());
    assert!(comes(|| computer.methods().len() > asked).await);
    assert_eq!(passed(), 0);
    assert!(!code.await?.has_pass());
    // The clock moves in milliseconds, and never early.
    assert!((3000..=3001).contains(&passed()), "{} ms", passed());
    // The next one gets its pass at once, although that request still hangs.
    (computer.service.answers_from).send_replace(computer.methods().len());
    let before = passed();
    let code = tokio::spawn(hold());
    assert!(comes(|| code.is_finished()).await, "it is held up");
    assert!(code.await?.has_pass());
    assert_eq!(passed(), before);
    Ok(())
}

/// A link takes no time unless the service has to hear of something first.
#[tokio::test]
async fn a_link_waits_only_for_the_service() -> Result<()> {
    for (what, relays, status) in [
        ("on other relays", Relays::Public, None),
        ("in another build", ours(), None),
        ("registered", ours(), Some(204)),
        ("refused", ours(), Some(403)),
        ("without the service", ours(), Some(503)),
        ("while a pairing code is open", ours(), Some(204)),
    ] {
        let computer = Computer::new().await?;
        computer.id()?;
        tokio::time::pause();
        if what == "in another build" {
            *TEST_ACCESS.lock() = None;
        }
        let code = what.contains("code");
        if code {
            crate::phones::offers().open()?;
        }
        computer.answers(status.unwrap_or(204));
        computer.runs();
        computer.choose(on(relays));
        let asked = usize::from(status.is_some());
        let decided = || status.is_none() || code || registered() || !without().is_null();
        assert!(comes(|| computer.methods().len() == asked && decided()).await);
        let start = tokio::time::Instant::now();
        let link = tokio::spawn(settles());
        let made = computer.stays_up_until(|| link.is_finished()).await;
        assert!(made, "it waits {what}");
        assert_eq!(start.elapsed(), Duration::ZERO, "{what}");
        assert_eq!(computer.methods().len(), asked, "{what}");
        tokio::time::resume();
    }
    Ok(())
}

/// Once it is made, the endpoint has been told of every move that is due, and
/// the service of whoever is let in.
#[tokio::test(flavor = "multi_thread")]
async fn a_link_is_made_where_the_computer_stays() -> Result<()> {
    let theirs = Relays::custom(&[THEIRS])?;
    let with_port = |relays: Relays, port| Connections { port, ..on(relays) };
    for (what, status, relays, port) in [
        ("registers", 204, ours(), 4000),
        (
            "cannot register, with another port",
            503,
            Relays::Public,
            5000,
        ),
        ("lets a new one in", 204, ours(), 4000),
        ("has one too many", 204, Relays::Public, 4000),
    ] {
        let computer = Computer::new().await?;
        computer.id()?;
        computer.runs();
        let phones = if what == "has one too many" { 20 } else { 1 };
        for _ in 0..phones {
            pair_a_phone();
        }
        if what != "registers" {
            let first = if port == 5000 { theirs.clone() } else { ours() };
            computer.choose(with_port(first.clone(), 4000));
            let up = computer.stays_up_until(|| uses().as_ref() == Some(&first));
            assert!(up.await, "{what}");
        }
        let before = computer.methods().len();
        computer.answers(status);
        computer.service.answers_from.send_replace(usize::MAX);
        let mut new = None;
        match what {
            "lets a new one in" | "has one too many" => new = Some(pair_a_phone()),
            _ => computer.choose(with_port(ours(), port)),
        }
        let start = std::time::Instant::now();
        let link = tokio::spawn(settles());
        let asked = computer.stays_up_until(|| computer.methods().len() > before);
        assert!(asked.await, "{what}");
        assert!(!link.is_finished(), "{what}: it is made too early");
        computer.service.answers_from.send_replace(0);
        assert!(
            computer.stays_up_until(|| link.is_finished()).await,
            "{what}"
        );
        assert!(start.elapsed() < REQUEST_LIMIT, "{what}: it got no answer");
        link.await?;

        let there = needs().context("no endpoint is wanted")?.settings;
        assert_eq!((&there.relays, there.port), (&relays, port), "{what}");
        for _ in 0..5 {
            look_again();
            real_time(Duration::from_millis(40)).await;
        }
        assert_eq!(needs().map(|needs| needs.settings), Some(there), "{what}");
        let requests = computer.service.requests();
        if let (Some(new), "lets a new one in") = (new, what) {
            let last = requests.last().context("no request")?;
            assert!(devices(last)?.to_string().contains(&new), "{what}");
        }
        assert!(requests.iter().all(|request| request.method != "POST"));
    }
    Ok(())
}

/// Two requests in a row get no answer: the one that is under way, and the one
/// that names the computer that is let in. They take ten seconds each, so before
/// that only the link's own limit can end its wait.
#[tokio::test]
async fn a_link_waits_ten_seconds_at_most() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    tokio::time::pause();
    computer.service.answers_from.send_replace(usize::MAX);
    computer.runs();
    computer.choose(on(ours()));
    assert!(comes(|| computer.methods() == ["PUT"]).await);
    computer.serves();
    tokio::time::sleep(Duration::from_secs(5)).await;
    pair_a_phone();
    let start = tokio::time::Instant::now();
    settles().await;
    let waited = start.elapsed().as_millis();
    assert!((10_000..=10_001).contains(&waited), "{waited} ms");
    assert_eq!(uses(), Some(Relays::Public));
    assert!(comes(|| computer.methods() == ["PUT", "PUT"]).await);
    Ok(())
}

/// Registered and on the relays that go with it: never one without the other,
/// also while a change of settings, or a code being opened, holds the lock.
#[tokio::test(flavor = "multi_thread")]
async fn the_registration_and_the_relays_change_together() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    for registers in [false, true] {
        let (before, after) = match registers {
            false => (ours(), Relays::Public),
            true => (Relays::Public, ours()),
        };
        let requests = computer.methods().len();
        let core = computer.core.clone();
        let (held, holds) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let locked = tokio::task::spawn_blocking(move || {
            crate::config::with_apply_lock(|| {
                let _ = held.send(());
                let _ = released.recv();
                drop(core);
            });
        });
        holds.await?;
        // One device too many, and then no more.
        match registers {
            false => (0..=20).for_each(|_| drop(pair_a_phone())),
            true => crate::phones::transports().clear(),
        }
        look_again();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(registered(), !registers, "it waits for the lock");
        assert_eq!(uses(), Some(before));
        release.send(())?;
        locked.await?;
        let there = || registered() == registers && uses().as_ref() == Some(&after);
        tokio::time::timeout(Duration::from_secs(10), async {
            while !there() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .context("it never changed")?;
        assert!(computer.methods().len() > requests, "it asked the service");
    }
    Ok(())
}

/// The service has forgotten this computer, or blocks it: it finds out now, not
/// a day later.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_pass_has_the_computer_register_again() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    computer.runs();
    computer.choose(on(ours()));
    computer.until(&["PUT"], &ours()).await?;
    computer.answers(403);
    assert!(!hold().await.has_pass());
    computer
        .until(&["PUT", "POST", "PUT"], &Relays::Public)
        .await
}

/// A phone scans a code minutes after it was made: the relays it names stay
/// while the link is made and until its code ends, and that ends by itself after
/// ten minutes.
#[tokio::test]
async fn an_open_code_keeps_the_relays_it_names_until_it_ends() -> Result<()> {
    for expires in [false, true] {
        let computer = Computer::new().await?;
        computer.id()?;
        // Registering takes longer than a code waits for it.
        computer.service.answers_from.send_replace(usize::MAX);
        tokio::time::pause();
        computer.runs();
        computer.choose(on(ours()));
        let code = tokio::spawn(hold());
        computer.until(&["PUT"], &Relays::Public).await?;
        let held = code.await?;
        assert!(!held.has_pass());
        computer.service.answers_from.send_replace(0);
        let file = computer.root.path().join(FILE);
        assert!(comes(|| file.exists()).await, "it never registered");
        computer.until(&["PUT"], &Relays::Public).await?;
        let offers = crate::phones::offers();
        let code = offers.open()?;
        drop(held);
        computer.until(&["PUT"], &Relays::Public).await?;
        if expires {
            offers.inner.lock().open[0].expires = std::time::Instant::now();
        } else {
            offers.cancel(&code.id);
        }
        // It looks by itself before long.
        tokio::time::sleep(Duration::from_secs(6)).await;
        let moved = comes(|| uses() == Some(ours())).await;
        assert!(moved, "the code still holds the relays");
        drop(computer);
        tokio::time::resume();
    }
    Ok(())
}

/// Someone chooses the hosted relays while a code is open. The endpoint may not
/// move there until the code ends, but it does not wait that long with the rest.
#[tokio::test]
async fn an_open_code_does_not_hold_a_choice_up() -> Result<()> {
    let computer = Computer::new().await?;
    computer.id()?;
    tokio::time::pause();
    computer.runs();
    let before = on(Relays::custom(&["https://relay.example.org/"])?);
    computer.choose(before.clone());
    computer.until(&[], &before.relays).await?;
    computer.serves();
    let offers = crate::phones::offers();
    let code = offers.open()?;
    let first = revision();
    let chosen = Connections {
        port: 5000,
        ..on(ours())
    };
    computer.service.answers_from.send_replace(usize::MAX);
    computer.choose(chosen.clone());
    computer.until(&["PUT"], &before.relays).await?;
    assert_eq!(needs().map(|needs| needs.settings), Some(before));
    computer.service.answers_from.send_replace(0);
    computer.until(&["PUT"], &Relays::Public).await?;
    assert_eq!(needs().map(|needs| needs.settings), Some(usable(chosen)));
    assert_eq!(revision(), first + 1, "it is applied, and nothing waits");
    offers.cancel(&code.id);
    // It looks by itself before long.
    tokio::time::sleep(Duration::from_secs(6)).await;
    computer.until(&["PUT"], &ours()).await?;
    assert_eq!(revision(), first + 2);
    Ok(())
}

/// When relays were asked, and which.
type Asked = Vec<(u64, Vec<RelayUrl>)>;

/// A computer that is registered and on hosted relays, with a simulated clock
/// from then on.
struct World {
    computer: Computer,
    kept: tokio::task::AbortHandle,
    start: tokio::time::Instant,
    asked: std::sync::Arc<parking_lot::Mutex<Asked>>,
    now: std::sync::Arc<parking_lot::Mutex<Works>>,
    /// What its endpoint last said: the settings it runs with and its relay.
    said: parking_lot::Mutex<Option<(u64, Option<&'static str>)>>,
}

/// What works.
#[derive(Clone, Copy, Debug)]
struct Works {
    /// Whether a computer can connect to hosted relays, and to others.
    hosted: bool,
    others: bool,
    /// Whether others answer when asked, and how long that takes.
    answers: bool,
    takes: Duration,
}
const ALL: Works = Works {
    hosted: true,
    others: true,
    answers: true,
    takes: Duration::ZERO,
};
const HOSTED_DOWN: Works = Works {
    hosted: false,
    ..ALL
};
const SLOW: Works = Works {
    takes: Duration::from_secs(4),
    ..HOSTED_DOWN
};
const OFFLINE: Works = Works {
    others: false,
    answers: false,
    ..HOSTED_DOWN
};

impl World {
    async fn new(chosen: Connections) -> Result<Self> {
        let computer = Computer::new().await?;
        if let Some(access) = &mut *TEST_ACCESS.lock() {
            access.relays = vec![OURS.parse()?, OURS_TOO.parse()?];
        }
        computer.id()?;
        let kept = computer.runs();
        computer.choose(chosen.clone());
        computer.until(&["PUT"], &chosen.relays).await?;
        tokio::time::pause();
        let start = tokio::time::Instant::now();
        let asked = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let now = std::sync::Arc::new(parking_lot::Mutex::new(ALL));
        let (asks, works) = (asked.clone(), now.clone());
        let answers = Box::new(move |relays: &[RelayUrl]| {
            asks.lock()
                .push((start.elapsed().as_secs(), relays.to_vec()));
            let works = *works.lock();
            (works.answers, works.takes)
        });
        *PUBLIC.lock() = Some(Public {
            relays: Relays::Public,
            answers,
        });
        Ok(Self {
            computer,
            kept,
            start,
            asked,
            now,
            said: parking_lot::Mutex::new(None),
        })
    }

    async fn starts_again(&mut self) {
        self.kept.abort();
        self.computer.starts_again().await;
        self.kept = self.computer.runs();
    }

    fn seconds(&self) -> u64 {
        self.start.elapsed().as_secs()
    }

    /// Lets time pass until second `end`. Its endpoint is connected to a relay
    /// it is told to use if that works, and says so only when that changes.
    /// Gives when it was told to use others.
    async fn until(&self, end: u64, works: Works) -> Vec<(u64, Relays)> {
        *self.now.lock() = works;
        let (mut moves, mut before) = (Vec::new(), uses().unwrap());
        while self.seconds() < end {
            let to = before.urls();
            let hosted = [OURS, OURS_TOO]
                .into_iter()
                .find(|relay| to.iter().any(|to| to.as_str() == *relay));
            let relay = match hosted {
                Some(relay) => works.hosted.then_some(relay),
                None => works.others.then_some(THEIRS),
            };
            let says = Some((revision(), relay));
            if std::mem::replace(&mut *self.said.lock(), says) != says {
                let ready = crate::phone_endpoint::test_publish_team_ready_relays;
                ready(&self.computer.core, false, relay.as_slice(), &mut vec![]);
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            let now = uses().unwrap();
            if now != before {
                moves.push((self.seconds(), now.clone()));
                before = now;
            }
        }
        moves
    }

    /// When which relays were asked, at most every 20 seconds.
    #[track_caller]
    fn asked(&self) -> Asked {
        let asked = self.asked.lock().clone();
        let apart = asked.windows(2).all(|two| two[1].0 >= two[0].0 + 20);
        assert!(apart, "{asked:?}");
        asked
    }
}

/// Whether the endpoint moved once, to `relays`, in one of these seconds.
#[track_caller]
fn moved(moves: &[(u64, Relays)], relays: &Relays, when: std::ops::RangeInclusive<u64>) {
    let [(at, to)] = moves else {
        panic!("{moves:?}");
    };
    assert!(to == relays && when.contains(at), "{moves:?}, not {when:?}");
}

/// After a full minute without a relay it asks n0's, and goes there once they
/// have answered twice. There it stays until the next start. It asks nobody
/// while a relay is connected, nor once it has left.
#[tokio::test]
async fn a_computer_leaves_hosted_relays_that_do_not_work() -> Result<()> {
    let mut world = World::new(on(ours())).await?;
    assert_eq!(world.until(1000, ALL).await, []);
    // Short gaps do not add up, nor does one before the endpoint restarted.
    assert_eq!(world.until(1055, HOSTED_DOWN).await, []);
    assert_eq!(world.until(1060, ALL).await, []);
    assert_eq!(world.until(1115, HOSTED_DOWN).await, []);
    world.computer.choose(Connections {
        port: 5000,
        ..on(ours())
    });
    // Which takes a moment.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(world.until(1170, HOSTED_DOWN).await, []);
    assert_eq!(world.asked(), []);

    let moves = world.until(1300, HOSTED_DOWN).await;
    moved(&moves, &Relays::Public, 1195..=1199);
    assert_eq!(world.until(20_000, ALL).await, []);
    assert_eq!(without(), "down");
    let asked = world.asked();
    assert!(asked.len() == 2 && asked[0].0 >= 1175, "{asked:?}");
    assert!(
        asked
            .iter()
            .all(|(_, relays)| *relays == Relays::Public.urls())
    );

    world.starts_again().await;
    assert_eq!(uses(), Some(ours()));
    let now = world.seconds();
    assert_eq!(world.until(now + 500, ALL).await, []);
    let moves = world.until(now + 600, HOSTED_DOWN).await;
    moved(&moves, &Relays::Public, now + 580..=now + 584);
    Ok(())
}

/// A relay is back while others are being asked, which takes a while.
#[tokio::test]
async fn a_computer_that_is_connected_again_stays() -> Result<()> {
    for back in [61, 70, 85, 87] {
        let world = World::new(on(ours())).await?;
        assert_eq!(world.until(back, SLOW).await, []);
        assert_eq!(world.until(back + 100, ALL).await, [], "{back}");
        drop(world);
        tokio::time::resume();
    }
    Ok(())
}

/// A relay is back once it is to leave, but before it can: something else holds
/// the settings.
#[tokio::test]
async fn a_computer_that_is_connected_again_before_it_leaves_stays() -> Result<()> {
    let world = World::new(on(ours())).await?;
    assert_eq!(world.until(5, ALL).await, []);
    let (core, asked) = (world.computer.core.clone(), world.asked.clone());
    let (runtime, (holds, held)) = (
        tokio::runtime::Handle::current(),
        std::sync::mpsc::channel(),
    );
    let holder = std::thread::spawn(move || {
        let _runtime = runtime.enter();
        crate::config::with_apply_lock(|| {
            holds.send(()).unwrap();
            let limit = std::time::Instant::now() + Duration::from_secs(20);
            while asked.lock().len() < 2 && std::time::Instant::now() < limit {
                std::thread::sleep(Duration::from_millis(5));
            }
            std::thread::sleep(Duration::from_millis(200));
            let ready = crate::phone_endpoint::test_publish_team_ready_relays;
            ready(&core, false, &[OURS], &mut vec![]);
            std::thread::sleep(Duration::from_millis(200));
        });
    });
    held.recv()?;
    assert_eq!(world.until(1000, HOSTED_DOWN).await, []);
    assert_eq!(world.asked().len(), 2);
    holder.join().unwrap();
    Ok(())
}

/// Its endpoint restarts while others are being asked: that is a new minute.
#[tokio::test]
async fn a_computer_that_restarts_its_endpoint_waits_for_a_minute_again() -> Result<()> {
    let world = World::new(on(ours())).await?;
    assert_eq!(world.until(62, SLOW).await, []);
    world.computer.choose(Connections {
        port: 5000,
        ..on(ours())
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    moved(&world.until(200, SLOW).await, &Relays::Public, 150..=153);
    Ok(())
}

/// With the internet away nothing answers, and n0's relays would not work
/// either. Nor does it leave as it is online again and not yet connected.
#[tokio::test]
async fn a_computer_that_is_offline_stays_on_hosted_relays() -> Result<()> {
    let world = World::new(on(ours())).await?;
    assert_eq!(world.until(20_000, OFFLINE).await, []);
    let asked = world.asked().len();
    // It asks once more before long, and is connected soon after.
    while world.asked().len() == asked {
        assert_eq!(world.until(world.seconds() + 1, HOSTED_DOWN).await, []);
    }
    let now = world.seconds();
    assert_eq!(world.until(now + 15, HOSTED_DOWN).await, []);
    assert_eq!(world.until(now + 1000, ALL).await, []);
    assert_eq!(world.asked().len(), asked + 1);
    Ok(())
}

/// Someone's own relays, beside hosted ones in one list, are what it goes to,
/// and so whom it asks. If they do not work either, it stays.
#[tokio::test]
async fn a_computer_with_relays_of_its_own_never_goes_to_public_ones() -> Result<()> {
    let both = on(Relays::custom(&[OURS, THEIRS])?);
    let theirs = Relays::custom(&[THEIRS])?;
    let world = World::new(both).await?;
    assert_eq!(world.until(2000, OFFLINE).await, []);
    let asked = world.asked();
    assert!(!asked.is_empty());
    assert!(asked.iter().all(|(_, relays)| *relays == theirs.urls()));
    moved(&world.until(2200, HOSTED_DOWN).await, &theirs, 2020..=2105);
    Ok(())
}

/// Without lookup a phone could lose it for good, and under an override the
/// endpoint stays where that says. No relay is asked either.
#[tokio::test]
async fn a_computer_without_lookup_or_under_an_override_stays() -> Result<()> {
    let world = World::new(Connections {
        lookup: Some(Lookup::None),
        ..on(ours())
    })
    .await?;
    assert_eq!(world.until(1000, HOSTED_DOWN).await, []);
    assert_eq!(world.asked(), []);
    drop(world);

    tokio::time::resume();
    let world = World::new(on(ours())).await?;
    TEST_OVERRIDE.store(true, Ordering::Release);
    look_again();
    assert_eq!(world.until(1000, HOSTED_DOWN).await, []);
    assert!(registered(), "so new codes still get a pass");
    assert_eq!(world.asked(), []);
    Ok(())
}

/// Someone chooses other hosted relays after it has left the ones before. What
/// it knew of those does not count: it goes to the new ones at once.
#[tokio::test]
async fn a_computer_tries_other_hosted_relays_at_once() -> Result<()> {
    let world = World::new(on(ours())).await?;
    moved(
        &world.until(200, HOSTED_DOWN).await,
        &Relays::Public,
        80..=84,
    );
    let others = Relays::custom(&[OURS_TOO])?;
    world.computer.choose(on(others.clone()));
    moved(&world.until(210, ALL).await, &others, 200..=203);
    assert_eq!(world.until(1000, ALL).await, []);
    Ok(())
}

/// An open code keeps it on n0's relays although it may use hosted ones. That it
/// is connected to none of n0's then says nothing about the hosted ones.
#[tokio::test]
async fn a_computer_judges_only_relays_that_it_uses() -> Result<()> {
    let world = World::new(on(ours())).await?;
    moved(
        &world.until(200, HOSTED_DOWN).await,
        &Relays::Public,
        80..=84,
    );
    let offers = crate::phones::offers();
    let code = offers.open()?;
    let others = Relays::custom(&[OURS_TOO])?;
    world.computer.choose(on(others.clone()));
    let public_down = Works {
        others: false,
        ..ALL
    };
    assert_eq!(world.until(500, public_down).await, []);
    assert_eq!(world.asked().len(), 2, "before it left");
    offers.cancel(&code.id);
    moved(&world.until(510, public_down).await, &others, 500..=507);
    assert_eq!(world.until(1000, public_down).await, []);
    Ok(())
}

/// Relays that take for ever to answer hold up nothing else.
#[tokio::test]
async fn a_computer_does_not_wait_for_relays_to_answer() -> Result<()> {
    let world = World::new(on(ours())).await?;
    let hangs = Works {
        takes: Duration::from_secs(100_000),
        ..HOSTED_DOWN
    };
    assert_eq!(world.until(100, hangs).await, []);
    assert_eq!(world.asked().len(), 1);
    // Too many to register, so it may not use hosted relays.
    for _ in 0..21 {
        pair_a_phone();
    }
    look_again();
    moved(&world.until(110, hangs).await, &Relays::Public, 100..=102);
    Ok(())
}

/// A server that says `what` to each request, or never says anything.
async fn says(what: Option<&'static str>) -> Result<RelayUrl> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let url = format!("http://{}", listener.local_addr()?);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = BufReader::new(&mut stream).lines();
                while request.next_line().await? != Some(String::new()) {}
                match what {
                    Some(what) => stream.write_all(what.as_bytes()).await,
                    None => std::future::pending().await,
                }
            });
        }
    });
    Ok(url.parse()?)
}

/// The real request: what it says, and what counts as a relay's answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_relay_is_asked_without_a_word_about_who_asks() -> Result<()> {
    let _computer = Computer::new().await?;
    let relay = MockServer::start(|_| MockResp::empty(200)).await;
    let url = |server: &MockServer| server.base_url.parse::<RelayUrl>();
    assert!(answer(&[url(&relay)?]).await);
    let [request] = &relay.requests()[..] else {
        panic!("{:?}", relay.requests());
    };
    assert_eq!((&*request.method, &*request.path), ("GET", "/ping"));
    assert!(request.body.is_empty());
    let headers: Vec<_> = request
        .headers
        .keys()
        .map(|name| name.to_lowercase())
        .collect();
    assert_eq!(headers, ["accept", "host"]);

    let to = relay.base_url.clone();
    let others: [Box<dyn Fn() -> MockResp + Send + Sync>; 4] = [
        Box::new(|| MockResp::json(200, json!("please sign in"))),
        Box::new(|| MockResp::empty(500)),
        Box::new(|| MockResp::empty(204)),
        Box::new(move || MockResp::redirect(format!("{to}/ping"))),
    ];
    for other in others {
        let server = MockServer::start(move |_| other()).await;
        assert!(!answer(&[url(&server)?]).await, "{:?}", server.requests());
        assert_eq!(server.requests().len(), 1, "once");
        assert!(
            answer(&[url(&server)?, url(&relay)?]).await,
            "one is enough"
        );
    }
    assert_eq!(relay.requests().len(), 5, "it followed no redirect");

    // Through a proxy that does not say how long the answer is.
    let chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
    assert!(answer(&[says(Some(chunked)).await?]).await);
    let page = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n";
    assert!(!answer(&[says(Some(page)).await?]).await);
    // Nor does it wait for one that never answers.
    let both = [says(None).await?, url(&relay)?];
    assert!(tokio::time::timeout(Duration::from_secs(3), answer(&both)).await?);
    Ok(())
}

/// Someone's own relays, beside hosted ones in one list, go on being used while
/// the hosted ones cannot be.
#[tokio::test]
async fn a_computer_keeps_its_own_relays_without_the_hosted_ones() -> Result<()> {
    let _computer = Computer::new().await?;
    let both = on(Relays::custom(&[OURS, THEIRS])?);
    let theirs = Connections {
        relays: Relays::custom(&[THEIRS])?,
        ..both.clone()
    };
    assert_eq!(usable(both), theirs);
    assert_eq!(usable(on(ours())), on(Relays::Public));
    Ok(())
}

/// A linked computer is told the relays this one uses, not those it is about to
/// leave.
#[tokio::test]
async fn a_linked_computer_is_told_relays_only_while_they_stay() -> Result<()> {
    let told = || crate::iroh_hosts::own_route().map(|route| route.relays);
    let computer = Computer::new().await?;
    computer.id()?;
    computer.runs();
    computer.choose(on(Relays::custom(&[THEIRS])?));
    assert_eq!(told(), None, "no endpoint yet");
    computer.serves();
    assert_eq!(told(), Some(vec![THEIRS.to_owned()]));
    computer.choose(on(ours()));
    assert_eq!(told(), None, "a change is under way");
    computer.choose(on(Relays::None));
    computer.serves();
    assert_eq!(told(), None, "it uses none");
    Ok(())
}

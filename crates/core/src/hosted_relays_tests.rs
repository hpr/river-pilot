use std::{sync::atomic::Ordering, time::Duration};

use anyhow::Result;
use river_pilot_net::{
    Connections, RelayUrl,
    settings::{Lookup, Relays},
};
use serde_json::{Value, json};

use crate::{
    app::Core,
    config::HOSTED_RELAYS,
    hosted_relays::{TEST_OVERRIDE, TEST_RELAYS, answer, reset_for_test, usable, watch},
    phone_endpoint::needs,
    share_byo_tests::{MockResp, MockServer},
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

/// A computer whose build has `OURS`. Its endpoint is told what to serve, but
/// never runs.
struct Computer {
    core: Core,
    /// What an open Settings page is told.
    told: std::sync::Arc<Told>,
    _root: tempfile::TempDir,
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
        *TEST_RELAYS.lock() = Some(vec![OURS.parse()?]);
        Ok(Self {
            core,
            told,
            _root: root,
            _guard: guard,
        })
    }

    fn choose(&self, connections: Connections) {
        self.core.state.config.lock().connections = Some(connections);
        crate::phones::configure(&self.core);
    }

    /// Watches its relays until the test ends.
    fn runs(&self) -> tokio::task::AbortHandle {
        let watches = tokio::spawn(watch(self.core.clone())).abort_handle();
        crate::phones::track_test_task(watches.clone());
        watches
    }

    /// As if its endpoint ran with the settings of now.
    fn serves(&self) {
        let ready = crate::phone_endpoint::test_publish_team_ready_relays;
        ready(&self.core, false, &[], &mut Vec::new());
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        *PUBLIC.lock() = None;
        reset_for_test();
    }
}

/// Why Settings says it is without the hosted relays, if it says so.
fn without(core: &Core) -> Value {
    let status = crate::hosted_relays::status(&core.state.config.lock());
    status.map_or(Value::Null, |status| status["without"].clone())
}

/// Lets real time pass.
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

fn ours() -> Relays {
    Relays::custom(&[OURS]).unwrap()
}

/// So choosing the hosted relays is one change, and leaves nothing behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_lookup_that_is_not_set_is_public_with_the_hosted_relays() -> Result<()> {
    let computer = Computer::new().await?;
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
        let told = needs().map(|needs| (needs.settings.relays.clone(), needs.settings.lookup()));
        assert_eq!(told, Some((relays.clone(), used)), "{relays:?}");
        let config = computer.core.state.config.lock().connections.clone();
        assert_eq!(
            config.unwrap().lookup,
            saved,
            "{relays:?}: it is never saved"
        );
    }
    Ok(())
}

/// Saves `relays` as a window does, with phones on.
async fn picks(computer: &Computer, relays: Value) -> Result<()> {
    let patch = json!({"connections": {"phones": true, "relays": relays}});
    crate::config::patch(&computer.core, patch).await
}

/// What the choice is here: the saved settings as everything reads them.
fn picked(computer: &Computer) -> Connections {
    crate::hosted_relays::read(&computer.core.state.config.lock()).unwrap()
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
    picks(&computer, json!("hosted")).await?;
    assert!(chosen());
    let saved = fs_err::read_to_string(&connections)?;
    assert!(saved.lines().any(|line| line == HOSTED_RELAYS), "{saved}");
    assert!(!saved.contains("lookup") && !saved.contains("example.com"));
    assert_eq!(uses(), Some(ours()));
    assert_eq!(picked(&computer).lookup(), Lookup::Public);

    // A later build has other ones.
    let both = Relays::custom(&[OURS_TOO, OURS])?;
    *TEST_RELAYS.lock() = Some(both.urls());
    assert_eq!(picked(&computer).relays, both);

    // One has none, and offers no such choice.
    *TEST_RELAYS.lock() = None;
    reload(&computer);
    let plain = picked(&computer);
    assert_eq!(
        (&plain.relays, plain.lookup()),
        (&Relays::Public, Lookup::Public)
    );
    assert_eq!(uses(), Some(Relays::Public));
    assert!(crate::hosted_relays::status(&computer.core.state.config.lock()).is_none());
    assert!(picks(&computer, json!("hosted")).await.is_err());
    *TEST_RELAYS.lock() = Some(ours().urls());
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
    picks(&computer, json!([OURS])).await?;
    assert_eq!(uses(), Some(ours()));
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

/// When relays were asked, and which.
type Asked = Vec<(u64, Vec<RelayUrl>)>;

/// A computer on hosted relays, with a simulated clock from then on.
struct World {
    computer: Computer,
    watches: tokio::task::AbortHandle,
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
        *TEST_RELAYS.lock() = Some(vec![OURS.parse()?, OURS_TOO.parse()?]);
        computer.choose(chosen.clone());
        assert_eq!(uses(), Some(chosen.relays));
        let watches = computer.runs();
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
            watches,
            start,
            asked,
            now,
            said: parking_lot::Mutex::new(None),
        })
    }

    /// As a new process does.
    fn starts_again(&mut self) {
        self.watches.abort();
        crate::hosted_relays::forget_for_test();
        crate::phones::configure(&self.computer.core);
        self.watches = self.computer.runs();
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
    assert_eq!(without(&world.computer.core), "down");
    let asked = world.asked();
    assert!(asked.len() == 2 && asked[0].0 >= 1175, "{asked:?}");
    assert!(
        asked
            .iter()
            .all(|(_, relays)| *relays == Relays::Public.urls())
    );

    world.starts_again();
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
    // With lookup on again it leaves.
    world.computer.choose(on(ours()));
    let moves = world.until(1200, HOSTED_DOWN).await;
    moved(&moves, &Relays::Public, 1080..=1085);
    drop(world);

    tokio::time::resume();
    let world = World::new(on(ours())).await?;
    TEST_OVERRIDE.store(true, Ordering::Release);
    assert_eq!(world.until(1000, HOSTED_DOWN).await, []);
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
    assert_eq!(uses(), Some(others.clone()));
    assert_eq!(world.until(1000, ALL).await, []);

    // The same ones too, once something else was chosen in between.
    moved(
        &world.until(1200, HOSTED_DOWN).await,
        &Relays::Public,
        1080..=1084,
    );
    assert_eq!(without(&world.computer.core), "down");
    world.computer.choose(on(Relays::custom(&[THEIRS])?));
    assert_eq!(without(&world.computer.core), Value::Null);
    world.computer.choose(on(others.clone()));
    assert_eq!(uses(), Some(others));
    Ok(())
}

/// An override is for trying relays out, also while hosted ones are down.
#[tokio::test]
async fn an_override_is_taken_at_its_word() -> Result<()> {
    let world = World::new(on(ours())).await?;
    let moves = world.until(200, HOSTED_DOWN).await;
    moved(&moves, &Relays::Public, 80..=84);
    assert_eq!(usable(on(ours())).relays, Relays::Public);
    TEST_OVERRIDE.store(true, Ordering::Release);
    assert_eq!(usable(on(ours())), on(ours()));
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
    let theirs = Relays::custom(&[THEIRS])?;
    world.computer.choose(on(theirs.clone()));
    assert_eq!(uses(), Some(theirs));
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
                while request
                    .next_line()
                    .await?
                    .is_some_and(|line| !line.is_empty())
                {}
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

/// A linked computer is told the relays this one uses, not those it is about to
/// leave.
#[tokio::test]
async fn a_linked_computer_is_told_relays_only_while_they_stay() -> Result<()> {
    let told = || crate::iroh_hosts::own_route().map(|route| route.relays);
    let computer = Computer::new().await?;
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

/// Two teammates may be on two hosted relays, and one of them on n0's. Whoever
/// chose only relays of their own, or none, is led to no other.
#[tokio::test]
async fn teammates_reach_each_other_on_any_hosted_relay() -> Result<()> {
    let computer = Computer::new().await?;
    *TEST_RELAYS.lock() = Some(vec![OURS.parse()?, OURS_TOO.parse()?]);
    let n0 = Relays::Public.urls()[0].to_string();
    let named = [OURS, OURS_TOO, &n0, THEIRS].map(str::to_owned);
    let taken = || {
        crate::team_sharing::iroh_protocol::filter_trusted_hosted_relays(
            &computer.core,
            named.to_vec(),
        )
    };
    for (relays, allowed) in [
        (json!("hosted"), vec![OURS, OURS_TOO, &*n0]),
        (json!("public"), vec![OURS, OURS_TOO, &*n0]),
        (json!([THEIRS, OURS]), vec![OURS, OURS_TOO, THEIRS]),
        (json!([THEIRS]), vec![THEIRS]),
        (json!("none"), vec![]),
    ] {
        picks(&computer, relays.clone()).await?;
        assert_eq!(taken(), allowed, "{relays}");
    }
    picks(&computer, json!("public")).await?;
    *TEST_RELAYS.lock() = None;
    assert_eq!(taken(), [n0]);
    Ok(())
}

/// Reading the settings, as saving a port does, forgets nothing, and it is said
/// only of the settings it is about.
#[tokio::test]
async fn that_they_are_down_belongs_to_the_choice() -> Result<()> {
    let world = World::new(on(ours())).await?;
    let moves = world.until(200, HOSTED_DOWN).await;
    moved(&moves, &Relays::Public, 80..=84);
    let core = &world.computer.core;
    // Something else is saved, and the endpoint has not heard of it yet.
    core.state.config.lock().connections = Some(on(Relays::Public));
    assert_eq!(without(core), Value::Null);
    assert_eq!(usable(on(Relays::None)), on(Relays::None));
    core.state.config.lock().connections = Some(on(ours()));
    assert_eq!(without(core), "down");
    assert_eq!(usable(on(ours())), on(Relays::Public));
    Ok(())
}

/// Nobody is asked for a computer that is on none of them, nor once something else
/// is chosen, though the endpoint restarts faster than anyone looks.
#[tokio::test]
async fn a_computer_on_other_relays_asks_nobody() -> Result<()> {
    for relays in [Relays::Public, Relays::None, Relays::custom(&[THEIRS])?] {
        let world = World::new(on(relays.clone())).await?;
        assert_eq!(world.until(500, OFFLINE).await, []);
        world.computer.choose(on(ours()));
        assert_eq!(world.until(530, HOSTED_DOWN).await, []);
        world.computer.choose(on(relays.clone()));
        assert_eq!(world.until(1000, OFFLINE).await, []);
        assert_eq!(world.asked(), [], "{relays:?}");
        drop(world);
        tokio::time::resume();
    }
    Ok(())
}

/// Phones are off, and a linked computer keeps the endpoint up.
#[tokio::test]
async fn a_computer_leaves_them_for_a_linked_one_too() -> Result<()> {
    let world = World::new(on(ours())).await?;
    crate::iroh_hosts::IrohHosts::update_for(&world.computer.core, |hosts| {
        hosts.allow = vec![crate::iroh_hosts::AllowedHost {
            endpoint: river_pilot_net::SecretKey::generate().public().to_string(),
            name: "laptop".into(),
            added_at: "2026-12-02T10:00:00Z".into(),
        }];
        Ok((true, ()))
    })?;
    world.computer.choose(Connections {
        phones: Some(false),
        ..on(ours())
    });
    assert_eq!(uses(), Some(ours()));
    moved(
        &world.until(200, HOSTED_DOWN).await,
        &Relays::Public,
        80..=85,
    );
    Ok(())
}

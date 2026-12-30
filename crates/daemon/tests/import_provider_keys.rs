//! `river-pilot-daemon import-provider-keys --stdin` as a command. What it prints
//! is passed on by the program that calls it.
#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]

use std::{
    io::Write as _,
    process::{Command, Stdio},
};

use anyhow::{Context as _, Result};

#[test]
fn a_key_in_the_wrong_place_is_never_printed() -> Result<()> {
    let home = tempfile::tempdir()?;
    let mut command = Command::new(env!("CARGO_BIN_EXE_river-pilot-daemon"))
        .args(["import-provider-keys", "--stdin", "--config"])
        .arg(home.path().join("config.toml"))
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("RIVER_PILOT_HOME", home.path().join("profile"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = command.stdin.take().context("no stdin")?;
    stdin.write_all(br#"["sk-91827364"]"#)?;
    drop(stdin);
    let output = command.wait_with_output()?;
    let printed = [output.stdout, output.stderr].concat();
    let printed = String::from_utf8_lossy(&printed);
    assert!(!output.status.success(), "{printed}");
    assert!(printed.contains("expected a list of objects"), "{printed}");
    assert!(!printed.contains("91827364"), "{printed}");
    Ok(())
}

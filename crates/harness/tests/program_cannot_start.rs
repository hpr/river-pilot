//! The model is told when a Code Mode program cannot start, and why.
mod failed_program;

#[tokio::test]
async fn the_model_sees_that_the_program_did_not_start() {
    let missing = std::env::temp_dir().join("no-such-river-pilot-program");
    river_pilot_harness::code_mode::set_worker_program(missing.clone());
    let output = failed_program::output_the_model_sees().await;
    assert!(
        output.starts_with("Error: Couldn't start the program: ")
            && output.contains(&missing.display().to_string()),
        "{output}"
    );
}

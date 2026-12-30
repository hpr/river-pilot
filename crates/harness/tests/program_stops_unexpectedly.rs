//! The model is told when a Code Mode program ends before it is done.
mod failed_program;

#[tokio::test]
async fn the_model_sees_that_the_program_stopped() {
    // With no program set, the harness runs this test binary, which knows no
    // such argument and exits at once.
    let output = failed_program::output_the_model_sees().await;
    assert!(
        output.starts_with("Error: The program stopped unexpectedly"),
        "{output}"
    );
}

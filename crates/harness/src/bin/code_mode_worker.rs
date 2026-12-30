fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(river_pilot_harness::code_mode::worker::run_worker_stdio() as u8)
}

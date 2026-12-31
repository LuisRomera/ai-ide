use aide_server::{Cli, Command, ServeArgs};
use clap::Parser;

fn main() -> anyhow::Result<()> {
    let command = Cli::parse().command.unwrap_or(Command::Serve(ServeArgs::default()));
    aide_core::extend_path();
    let runtime = tokio::runtime::Runtime::new()?;
    let result = runtime.block_on(command.run());
    // A blocked terminal write must not keep the process alive.
    runtime.shutdown_background();
    result
}

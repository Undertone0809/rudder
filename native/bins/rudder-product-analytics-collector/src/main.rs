mod report_client;

use rudder_product_analytics_collector_core::{
    CollectorConfig, MigrationConfig, migrate, run_until_shutdown,
};

#[tokio::main]
async fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if let Err(error) = run(&args).await {
        eprintln!("rudder-product-analytics-collector failed: {error}");
        std::process::exit(1);
    }
}

async fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args.first().map(String::as_str) {
        Some("--report") => return report_client::run(&args[1..]).await,
        Some("--version") if args.len() == 1 => {
            println!(
                "rudder-product-analytics-collector {}",
                env!("CARGO_PKG_VERSION")
            );
            return Ok(());
        }
        Some("--help" | "-h") if args.len() == 1 => {
            println!(
                "Usage: rudder-product-analytics-collector [--migrate | --report [--from ISO] [--to ISO] [--output PATH]]"
            );
            return Ok(());
        }
        Some("--migrate") if args.len() == 1 => {}
        None => {}
        Some(arg) => return Err(format!("Unknown or incomplete argument: {arg}").into()),
    }
    tracing_subscriber::fmt()
        .with_env_filter(std::env::var("RUST_LOG").unwrap_or_else(|_| "info".to_owned()))
        .json()
        .init();
    if args.is_empty() {
        run_until_shutdown(CollectorConfig::from_env()?).await?;
    } else {
        migrate(&MigrationConfig::from_env()?).await?;
        println!("Product analytics migrations complete");
    }
    Ok(())
}

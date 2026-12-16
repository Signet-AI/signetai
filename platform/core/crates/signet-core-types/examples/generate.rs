#![forbid(unsafe_code)]

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let directory = std::env::args().nth(1).ok_or("output directory required")?;
    signet_core_types::write(std::path::Path::new(&directory))
}

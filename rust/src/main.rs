use api::{Api, env, flag};
use contract::Mode;
use serde_json::{Value as V, json};
use url::Url;
type Res<T> = Result<T, String>;
fn s(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn n(v: &V) -> i64 {
    v.as_i64()
        .unwrap_or_else(|| v.as_f64().unwrap_or_default() as i64)
}
fn arr(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn cut(t: &str, max: usize) -> String {
    t.chars().take(max).collect()
}
fn iso(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}
fn enc(t: &str) -> String {
    url::form_urlencoded::byte_serialize(t.as_bytes()).collect()
}
fn select(v: &V, fields: &str) -> V {
    let mut out = json!({});
    for k in fields.split_whitespace() {
        if let Some(item) = v.get(k) {
            out[k] = item.clone()
        }
    }
    out
}
macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).unwrap());
        &*RE
    }};
}
mod api;
mod provider;
use provider::{
    Content, INACCESSIBLE, Image, ImageError, ImageStep, Page, Post, Provider, Read, Service,
    Submission,
};
mod contract;
mod images;
mod links;
mod posts;
mod reads;
mod rpc;
#[cfg(test)]
mod tests;
mod write;

#[tokio::main]
async fn main() -> Result<(), String> {
    let mut http = flag("REDDIT_BUDDY_HTTP");
    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--http" => http = true,
            "--version" | "-v" => {
                println!("{}", rpc::version());
                return Ok(());
            }
            "--help" | "-h" => {
                println!(
                    "reddit-mcp-buddy [--http]\nDefaults to stdio. See README for existing approved Reddit credentials."
                );
                return Ok(());
            }
            _ => return Err("Unsupported option. Use --help for usage.".into()),
        }
    }
    let home = std::env::home_dir().ok_or("Missing home directory")?;
    let auth = api::Auth::load(env, &home)?;
    let api = Api::new(auth, flag("REDDIT_BUDDY_NO_CACHE"))?;
    let requested = flag("REDDIT_BUDDY_WRITE");
    let mut service = Service::new(
        api,
        Mode::parse(&env("REDDIT_BUDDY_NSFW")),
        write::Gate::configured(env),
    );
    service.enable(!http, requested).await;
    if let Some(user) = service.writer() {
        eprintln!("Write tools enabled as u/{user} (stdio only)")
    } else if requested {
        eprintln!(
            "Write tools requested but disabled. Check transport, credentials, identity and scopes."
        )
    }
    if let Err(e) = service.provider.require() {
        eprintln!("{e}")
    }
    if http {
        rpc::http(service).await
    } else {
        rpc::stdio(service).await
    }
}

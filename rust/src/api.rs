use crate::*;
mod reddit;
use reddit::rejection;
use reqwest::{Client, RequestBuilder, Response};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, SystemTime};
use tokio::time::{Instant, sleep};

pub fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_owned()
}
pub fn flag(name: &str) -> bool {
    matches!(
        env(name).to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn clean(value: String) -> String {
    if value.starts_with("\u{24}{") && !value.contains('}') {
        return String::new();
    }
    let mut rest = value.clone();
    while let std::borrow::Cow::Owned(t) = re!(r"\$\{[^{}]*\}").replace_all(&rest, "") {
        rest = t
    }
    if re!(r"\$[A-Z_][A-Z0-9_]*").replace_all(&rest, "").is_empty() {
        String::new()
    } else {
        value
    }
}
#[derive(Default)]
pub struct Auth {
    pub config: V,
    pub from_env: bool,
}
impl Auth {
    pub fn load(get: impl Fn(&str) -> String, home: &std::path::Path) -> Res<Self> {
        let read = |key| clean(get(key));
        let mut c = json!({"clientId":read("REDDIT_CLIENT_ID"),"clientSecret":read("REDDIT_CLIENT_SECRET"),
 "username":read("REDDIT_USERNAME"),"password":read("REDDIT_PASSWORD"),"refreshToken":read("REDDIT_REFRESH_TOKEN"),"userAgent":read("REDDIT_USER_AGENT")});
        if !s(&c["refreshToken"]).is_empty() {
            if !s(&c["password"]).is_empty() {
                return Err("Set REDDIT_REFRESH_TOKEN or REDDIT_PASSWORD, not both.".into());
            }
            if !configured(&c) {
                return Err(
                    "REDDIT_REFRESH_TOKEN requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET."
                        .into(),
                );
            }
        }
        let from_env = configured(&c);
        if !from_env {
            c = std::fs::read(home.join(".reddit-mcp-buddy/auth.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
        }
        Ok(Self {
            config: c,
            from_env,
        })
    }
    pub fn user(&self) -> bool {
        let c = &self.config;
        self.from_env && !s(&c["refreshToken"]).is_empty()
            || !s(&c["username"]).is_empty() && !s(&c["password"]).is_empty()
    }
    pub fn scopes(&self) -> bool {
        let scope = s(&self.config["scope"]);
        ["identity", "read", "submit", "flair"]
            .iter()
            .all(|k| scope.split_whitespace().any(|v| v == "*" || v == *k))
    }
    fn grant(&self) -> V {
        let c = &self.config;
        if self.from_env && !s(&c["refreshToken"]).is_empty() {
            json!({"grant_type":"refresh_token","refresh_token":c["refreshToken"]})
        } else if self.user() {
            json!({"grant_type":"password","username":c["username"],"password":c["password"]})
        } else {
            json!({"grant_type":"client_credentials"})
        }
    }
}

fn configured(c: &V) -> bool {
    !s(&c["clientId"]).is_empty() && !s(&c["clientSecret"]).is_empty()
}

struct Entry {
    page: Page,
    until: Instant,
    size: usize,
    uses: u64,
    last: Instant,
}
#[derive(Default)]
struct Cache {
    items: HashMap<String, Entry>,
    bytes: usize,
}
impl Cache {
    fn store(&mut self, key: String, page: Page, minutes: u64) {
        const MAX: usize = 50 * 1024 * 1024;
        let size = key.len() + page.data.to_string().len() + 128;
        if size > MAX {
            return;
        }
        let now = Instant::now();
        self.items.retain(|k, v| {
            if v.until <= now || k == &key {
                self.bytes -= v.size;
                false
            } else {
                true
            }
        });
        while self.bytes + size > MAX {
            let Some(key) = self
                .items
                .iter()
                .min_by_key(|(_, e)| (e.uses, e.last))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.bytes -= self.items.remove(&key).unwrap().size;
        }
        self.items.insert(
            key,
            Entry {
                page,
                until: now + Duration::from_secs(60 * minutes),
                uses: 0,
                size,
                last: now,
            },
        );
        self.bytes += size;
    }
}
pub struct Api {
    pub auth: Auth,
    pub client: Client,
    pub limit: usize,
    pub no_cache: bool,
    pub acting: Option<String>,
    cache: Cache,
    requests: VecDeque<Instant>,
    #[cfg(test)]
    pub mock: crate::tests::Mock,
}

pub fn redirect(response: &Response) -> Res<Url> {
    let location = response
        .headers()
        .get("location")
        .and_then(|x| x.to_str().ok())
        .ok_or("Missing redirect")?;
    response
        .url()
        .join(location)
        .map_err(|_| "Invalid redirect".into())
}
pub fn retry_after(response: &Response) -> Option<f64> {
    let header = |name: &str| response.headers().get(name)?.to_str().ok();
    if let Some(raw) = header("retry-after") {
        if let Ok(secs) = raw.parse::<f64>()
            && secs >= 0.
        {
            return Some(secs);
        }
        if let Ok(date) = httpdate::parse_http_date(raw) {
            return Some(
                date.duration_since(SystemTime::now())
                    .unwrap_or_default()
                    .as_secs_f64(),
            );
        }
    }
    if response.status() == 429 {
        return header("x-ratelimit-reset")?
            .parse::<f64>()
            .ok()
            .filter(|n| *n >= 0.)
            .map(|n| n + 1.);
    }
    None
}

impl Api {
    pub fn new(auth: Auth, no_cache: bool) -> Res<Self> {
        let ua = s(&auth.config["userAgent"]);
        let client = Client::builder()
            .user_agent(if ua.is_empty() {
                "RedditBuddy/1.0 (by /u/karanb192)"
            } else {
                ua
            })
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "Invalid HTTP configuration")?;
        let limit = if !configured(&auth.config) {
            10
        } else if auth.user() {
            100
        } else {
            60
        };
        Ok(Self {
            auth,
            client,
            limit,
            no_cache,
            acting: None,
            cache: Cache::default(),
            requests: VecDeque::new(),
            #[cfg(test)]
            mock: Default::default(),
        })
    }
    pub fn check_auth(&self) -> Res<()> {
        if !configured(&self.auth.config) {
            return Err(s(&contract::CONTRACT["access"]).to_owned());
        }
        Ok(())
    }
    pub fn charge(&mut self) -> Res<()> {
        self.require()?;
        self.requests
            .retain(|i| i.elapsed() < Duration::from_secs(60));
        if self.requests.len() >= self.limit {
            return Err(format!(
                "Rate limit reached ({0}/{0}). Wait {1} seconds.",
                self.limit,
                60 - self.requests[0].elapsed().as_secs()
            ));
        }
        self.requests.push_back(Instant::now());
        Ok(())
    }
    pub async fn send(&mut self, request: RequestBuilder) -> Res<Response> {
        let r = request.build().map_err(|_| "Invalid request")?;
        #[cfg(test)]
        {
            self.mock.respond(r)
        }
        #[cfg(not(test))]
        {
            self.client
                .execute(r)
                .await
                .map_err(|_| "Reddit request failed or timed out".to_owned())
        }
    }

    async fn token(&mut self) -> Res<String> {
        self.require()?;
        let c = &self.auth.config;
        if n(&c["expiresAt"]) > chrono::Utc::now().timestamp_millis() + 10000
            && !s(&c["accessToken"]).is_empty()
        {
            return Ok(s(&c["accessToken"]).into());
        }
        let request = self
            .client
            .post("https://www.reddit.com/api/v1/access_token")
            .basic_auth(s(&c["clientId"]), Some(s(&c["clientSecret"])))
            .form(&self.auth.grant());
        let r = self.send(request).await?;
        if !r.status().is_success() {
            return Err(format!(
                "Reddit rejected OAuth grant (HTTP {})",
                r.status().as_u16()
            ));
        }
        let t: V = r.json().await.map_err(|_| "Invalid OAuth JSON")?;
        let expires = n(&t["expires_in"]);
        if t.get("error").is_some()
            || s(&t["access_token"]).len() < 10
            || s(&t["token_type"]).is_empty()
            || !t["scope"].is_string()
            || !(1..=31536000).contains(&expires)
        {
            return Err("Invalid OAuth token response".into());
        }
        let c = &mut self.auth.config;
        c["accessToken"] = t["access_token"].clone();
        c["expiresAt"] = json!(chrono::Utc::now().timestamp_millis() + expires * 1000);
        c["scope"] = t["scope"].clone();
        Ok(s(&c["accessToken"]).into())
    }

    pub async fn enable(&mut self, stdio: bool, requested: bool) {
        if !stdio || !requested || !self.auth.from_env || !self.auth.user() {
            return;
        }
        let Ok(me) = self.get("/api/v1/me", &[], 0).await else {
            return;
        };
        let name = s(&me["name"]);
        let expected = s(&self.auth.config["username"]);
        if !name.is_empty()
            && (expected.is_empty() || name.eq_ignore_ascii_case(expected))
            && self.auth.scopes()
        {
            self.acting = Some(name.to_owned())
        }
    }
    pub fn invalidate(&mut self) {
        self.cache = Cache::default()
    }
    pub async fn get(&mut self, path: &str, query: &[(&str, &str)], minutes: u64) -> Res<V> {
        Ok(self.page(path, query, minutes).await?.data)
    }
    pub async fn page(&mut self, path: &str, query: &[(&str, &str)], minutes: u64) -> Res<Page> {
        self.require()?;
        let url = self
            .client
            .get(format!("https://oauth.reddit.com{path}"))
            .query(query)
            .query(&[("raw_json", "1")])
            .build()
            .map_err(|_| "Invalid Reddit endpoint")?
            .url()
            .clone();
        let key = format!("{minutes}:{url}");
        if minutes > 0
            && !self.no_cache
            && let Some(hit) = self.cache.items.get_mut(&key)
            && hit.until > Instant::now()
        {
            hit.uses += 1;
            hit.last = Instant::now();
            return Ok(hit.page.clone());
        }
        for attempt in 0..=2 {
            self.charge()?;
            let token = self.token().await?;
            let result = self
                .send(
                    self.client
                        .get(url.clone())
                        .bearer_auth(token)
                        .header("Accept", "application/json"),
                )
                .await;
            let delay = Duration::from_millis(100 << attempt);
            let r = match result {
                Err(_) if attempt < 2 => {
                    sleep(delay).await;
                    continue;
                }
                other => other?,
            };
            let code = r.status().as_u16();
            if code == 401 {
                self.auth.config["expiresAt"] = json!(0);
                if attempt < 2 {
                    continue;
                }
            }
            if matches!(code, 429 | 503) {
                let secs = retry_after(&r).unwrap_or(delay.as_secs_f64());
                if attempt < 2 && secs <= 5. {
                    sleep(Duration::from_secs_f64(secs)).await;
                    continue;
                }
                return Err(format!("Reddit HTTP {code}. Retry in {}s.", secs.ceil()));
            }
            if !r.status().is_success() {
                return Err(format!("Reddit HTTP {code}"));
            }
            let data: V = r.json().await.map_err(|_| "Invalid Reddit JSON")?;
            let page = Page {
                data,
                fetched: iso(chrono::Utc::now().timestamp_millis()),
            };
            if minutes > 0 && !self.no_cache {
                self.cache.store(key, page.clone(), minutes)
            }
            return Ok(page);
        }
        Err("Reddit read failed".into())
    }

    pub async fn submit(&mut self, path: &str, form: &V) -> Res<V> {
        if self.acting.is_none() {
            return Err("Writes disabled".into());
        }
        self.charge()?;
        let token = self.token().await?;
        if !self.auth.scopes() {
            return Err("OAuth write scopes missing".into());
        }
        let req = self
            .client
            .post(format!("https://oauth.reddit.com{path}"))
            .bearer_auth(token)
            .form(form);
        let unknown = "Write outcome unknown. It was not retried. Check the acting user's newest submissions before retrying.";
        let r = self.send(req).await.map_err(|_| unknown)?;
        let code = r.status().as_u16();
        match code {
            401 => {
                self.auth.config["expiresAt"] = json!(0);
                return Err("Write rejected (401). Token invalidated. No automatic retry.".into());
            }
            403 | 404 => return Err("Cannot write there (private, quarantined or banned).".into()),
            429 => {
                return Err(
                    "Reddit rate-limited the write (HTTP 429). Wait before retrying.".into(),
                );
            }
            500..=599 => return Err(unknown.into()),
            200..=299 => (),
            _ => return Err(format!("Reddit rejected the write (HTTP {code})")),
        }
        let data: V = r.json().await.map_err(|_| unknown)?;
        if !arr(&data["json"]["errors"]).is_empty() {
            return Err(rejection(&data["json"]["errors"]));
        }
        Ok(data)
    }
}

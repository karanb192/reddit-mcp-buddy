use super::*;
use ImageError::{Large, Limited, Other};

fn records(listing: &V, kind: &str) -> V {
    V::Array(
        arr(&listing["data"]["children"])
            .iter()
            .filter(|c| (kind.is_empty() || c["kind"] == kind) && c["data"].is_object())
            .map(|c| c["data"].clone())
            .collect(),
    )
}
fn comments(listing: &V) -> V {
    let mut children = records(listing, "t1");
    for child in children.as_array_mut().unwrap() {
        child["replies"] = comments(&child["replies"])
    }
    children
}
fn adult_param(include: bool) -> &'static str {
    if include { "on" } else { "off" }
}

impl Provider for Api {
    fn require(&self) -> Res<()> {
        self.check_auth()
    }
    fn limit(&self) -> usize {
        self.limit
    }
    fn writer(&self) -> Option<&str> {
        self.acting.as_deref()
    }

    async fn read(&mut self, request: Read<'_>) -> Res<Page> {
        self.require()?;
        use Read::*;
        let raw = match request {
            Browse {
                sub,
                sort,
                time,
                limit,
            } => {
                let limit = limit.to_string();
                let mut query = vec![("limit", limit.as_str())];
                if !time.is_empty() && matches!(sort, "top" | "controversial") {
                    query.push(("t", time))
                }
                self.get(&format!("/r/{}/{sort}.json", enc(sub)), &query, 5)
                    .await?
            }
            Search {
                sub,
                query,
                sort,
                time,
                limit,
                adult,
            } => {
                let prefix = if sub.is_empty() {
                    String::new()
                } else {
                    format!("/r/{}", enc(sub))
                };
                self.get(
                    &format!("{prefix}/search.json"),
                    &[
                        ("q", query),
                        ("sort", sort),
                        ("t", time),
                        ("limit", &limit.to_string()),
                        ("restrict_sr", if sub.is_empty() { "false" } else { "true" }),
                        ("include_over_18", adult_param(adult)),
                    ],
                    10,
                )
                .await?
            }
            About(sub) | Capabilities(sub) => {
                let time = if matches!(request, Capabilities(_)) {
                    15
                } else {
                    5
                };
                let about = self
                    .get(&format!("/r/{}/about.json", enc(sub)), &[], time)
                    .await;
                return match about {
                    Err(e) if matches!(e.as_str(), "Reddit HTTP 403" | "Reddit HTTP 404") => {
                        Err(INACCESSIBLE.into())
                    }
                    r => Ok(Page::new(r?["data"].clone())),
                };
            }
            Find { .. } | Names(_) => {
                let mut result = if let Find {
                    query,
                    limit,
                    adult,
                } = request
                {
                    let limit = limit.to_string();
                    let mut q = vec![("q", query), ("limit", &limit)];
                    if adult {
                        q.push(("include_over_18", "on"))
                    }
                    self.page("/subreddits/search.json", &q, 5).await?
                } else if let Names(names) = request {
                    self.page("/api/info.json", &[("sr_name", &names.join(","))], 5)
                        .await?
                } else {
                    unreachable!()
                };
                result.data = records(&result.data, "t5");
                return Ok(result);
            }
            User(user) => {
                return Ok(Page::new(
                    self.get(&format!("/user/{}/about.json", enc(user)), &[], 15)
                        .await?["data"]
                        .clone(),
                ));
            }
            History {
                user,
                comments,
                period,
                limit,
            } => {
                let kind = if comments { "comments" } else { "submitted" };
                self.get(
                    &format!("/user/{}/{kind}.json", enc(user)),
                    &[
                        ("sort", if period == "all" { "new" } else { "top" }),
                        ("t", period),
                        ("limit", &limit.to_string()),
                    ],
                    5,
                )
                .await?
            }
            Share { sub, code } => {
                self.charge()?;
                let r = self
                    .send(self.client.get(format!(
                        "https://www.reddit.com/r/{}/s/{}",
                        enc(sub),
                        enc(code)
                    )))
                    .await?;
                if !matches!(r.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                    return Err("Could not resolve Reddit share link".into());
                }
                let u = redirect(&r)?;
                if u.scheme() != "https"
                    || !u
                        .host_str()
                        .is_some_and(|h| h == "reddit.com" || h.ends_with(".reddit.com"))
                {
                    return Err("Unsafe share redirect".into());
                }
                return Ok(Page::new(json!(u.as_str())));
            }
            Info(id) => {
                let listing = self
                    .get("/api/info.json", &[("id", &format!("t3_{id}"))], 0)
                    .await?;
                return Ok(Page::new(listing["data"]["children"][0]["data"].clone()));
            }
            Thread {
                sub,
                id,
                limit,
                depth,
                sort,
            } => {
                let thread = self
                    .get(
                        &format!("/r/{}/comments/{}.json", enc(sub), enc(id)),
                        &[
                            ("limit", &limit.to_string()),
                            ("sort", sort),
                            ("depth", &depth.to_string()),
                        ],
                        10,
                    )
                    .await?;
                return Ok(Page::new(
                    json!({"post":thread[0]["data"]["children"][0]["data"],"comments":comments(&thread[1])}),
                ));
            }
            Rules(sub) => {
                return Ok(Page::new(
                    self.get(&format!("/r/{}/about/rules.json", enc(sub)), &[], 15)
                        .await?["rules"]
                        .clone(),
                ));
            }
            Requirements(sub) => {
                return Ok(Page::new(
                    self.get(&format!("/api/v1/{}/post_requirements", enc(sub)), &[], 15)
                        .await?,
                ));
            }
            Flairs(sub) => {
                let raw = match self
                    .get(&format!("/r/{}/api/link_flair_v2.json", enc(sub)), &[], 15)
                    .await
                {
                    Err(e) if e == "Reddit HTTP 403" => {
                        let selector = self
                            .submit(&format!("/r/{}/api/flairselector", enc(sub)), &json!({}))
                            .await?;
                        V::Array(arr(&selector["choices"]).iter().map(|c|json!({"id":c["flair_template_id"],"text":c["flair_text"],"text_editable":c["flair_text_editable"]})).collect())
                    }
                    Err(e) if e == "Reddit HTTP 404" => json!([]),
                    r => r?,
                };
                return Ok(Page::new(raw));
            }
        };
        Ok(Page::new(records(&raw, "")))
    }

    async fn image(&mut self, url: &str, budget: usize) -> Image {
        self.require().map_err(Other)?;
        let mut current = url.to_owned();
        for _ in 0..=3 {
            if !images::allowed(&current) {
                return Err(Other("not a Reddit image host".into()));
            }
            self.charge().map_err(Limited)?;
            let mut r = self
                .send(self.client.get(&current).header("Accept", "image/*"))
                .await
                .map_err(Other)?;
            if r.status().is_redirection() {
                current = redirect(&r).map_err(Other)?.into();
                continue;
            }
            if r.status() == 429 {
                return Err(Limited("Image host rate limit (HTTP 429)".into()));
            }
            if !r.status().is_success() {
                return Err(Other(format!("HTTP {}", r.status().as_u16())));
            }
            if let Some(size) = r.content_length()
                && size > budget as u64
            {
                return Err(Large(Some(size)));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = r
                .chunk()
                .await
                .map_err(|_| Other("Image download failed".into()))?
            {
                if bytes.len() + chunk.len() > budget {
                    return Err(Large(None));
                }
                bytes.extend_from_slice(&chunk)
            }
            let kind = match bytes.as_slice() {
                [137, 80, 78, 71, 13, 10, 26, 10, ..] => "image/png",
                [255, 216, 255, ..] => "image/jpeg",
                b if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") => "image/gif",
                b if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") => "image/webp",
                _ => return Err(Other("not a PNG, JPEG, GIF or WebP image".into())),
            };
            return Ok((bytes, kind));
        }
        Err(Other("too many redirects".into()))
    }

    async fn publish(&mut self, submission: Submission<'_>) -> Res<V> {
        let uncertain = "Unexpected write response. Check the account before retrying.";
        let result = match submission {
            Submission::Post(a) => {
                let mut form = select(a, "title flair_id flair_text resubmit nsfw spoiler");
                form["api_type"] = json!("json");
                form["sr"] = a["subreddit"].clone();
                form["kind"] = json!(if a["link_url"].is_string() {
                    "link"
                } else {
                    "self"
                });
                form["sendreplies"] = a["send_replies"].clone();
                if let Some(v) = a.get("body_markdown") {
                    form["text"] = v.clone()
                }
                if let Some(v) = a.get("link_url") {
                    form["url"] = v.clone()
                }
                let body = self.submit("/api/submit", &form).await?;
                let data = &body["json"]["data"];
                let id = data["id"]
                    .as_str()
                    .or(data["name"].as_str())
                    .ok_or(uncertain)?
                    .trim_start_matches("t3_");
                if id.is_empty() || s(&data["url"]).is_empty() {
                    return Err(uncertain.into());
                }
                json!({"post_id":id,"url":data["url"]})
            }
            Submission::Comment { target, text } => {
                let body = self
                    .submit(
                        "/api/comment",
                        &json!({"api_type":"json","thing_id":target,"text":text}),
                    )
                    .await?;
                let data = &body["json"]["data"]["things"][0]["data"];
                let id = s(&data["id"]).trim_start_matches("t1_");
                if id.is_empty() {
                    return Err(uncertain.into());
                }
                let path = re!(r"^https?://[^/]+").replace(s(&data["permalink"]), "");
                json!({"comment_id":id,"permalink":format!("https://reddit.com{path}")})
            }
        };
        self.invalidate();
        Ok(result)
    }
}

pub(super) fn rejection(errors: &V) -> String {
    for e in arr(errors) {
        let message = match s(&e[0]) {
            "RATELIMIT" => {
                let wait = re!(r"(?i)([0-9]+)\s*(minute|second)")
                    .captures(s(&e[1]))
                    .and_then(|c| {
                        let n = c[1].parse::<u64>().ok()?;
                        Some(if c[2].eq_ignore_ascii_case("second") {
                            n.div_ceil(60)
                        } else {
                            n
                        })
                    });
                return format!(
                    "Reddit rate-limited this account. {} Do not retry immediately.",
                    wait.map(|m| format!("Wait about {m} minute(s)."))
                        .unwrap_or_default()
                );
            }
            "ALREADY_SUB" => "Link already submitted. Use resubmit only if deliberate.",
            "SUBMIT_VALIDATION_FLAIR_REQUIRED" => {
                "Post flair required. Call subreddit_rules and choose a flair_id."
            }
            "SUBREDDIT_NOTALLOWED" => "Posting restricted. Do not retry.",
            "NO_URL" | "BAD_URL" => "Provide a valid link_url.",
            "THREAD_LOCKED" => "Thread locked. Stop.",
            "TOO_OLD" => "Thread archived. Stop.",
            "DELETED_LINK" | "DELETED_COMMENT" => "Target deleted. Stop.",
            _ => continue,
        };
        return message.into();
    }
    "Reddit rejected the write. Check inputs against subreddit rules.".into()
}

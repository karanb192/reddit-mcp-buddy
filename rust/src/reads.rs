use crate::*;
use std::collections::HashSet;

pub fn post(data: &V, max: usize, details: bool, browse: bool) -> V {
    let mut p = select(
        data,
        "id title author score upvote_ratio num_comments created_utc url subreddit is_video link_flair_text",
    );
    p["permalink"] = json!(format!("https://reddit.com{}", s(&data["permalink"])));
    for (to, from) in [
        ("nsfw", "over_18"),
        ("is_text_post", "is_self"),
        ("stickied", "stickied"),
        ("locked", "locked"),
    ] {
        if (to == "locked" && !details) || (to == "stickied" && !details && !browse) {
            continue;
        }
        if let Some(value) = data.get(from) {
            p[to] = value.clone()
        }
    }
    if let Some(text) = data["selftext"].as_str() {
        let content = cut(text, max);
        if details && content.len() < text.len() {
            p["content_truncated"] = json!(true);
            p["content_length"] = json!(text.chars().count())
        }
        p["content"] = json!(content)
    }
    p
}
fn note(v: &mut V, msg: &str) {
    let prev = s(&v["note"]);
    v["note"] = json!(format!("{prev} {msg}").trim())
}
fn size(a: &V, k: &str) -> usize {
    n(&a[k]) as usize
}
impl<P: Provider> Service<P> {
    pub async fn listing(&mut self, a: &V, browse: bool) -> Res<V> {
        let sub = s(&a["subreddit"]);
        let sort = s(&a["sort"]);
        let time = s(&a["time"]);
        let limit = size(a, "limit");
        let adult = self.mode.include(a);
        let mut found = vec![];
        if browse {
            found.push(
                self.read(Read::Browse {
                    sub,
                    sort,
                    time,
                    limit,
                })
                .await?,
            )
        } else {
            let mut subs: Vec<_> = arr(&a["subreddits"]).iter().map(s).collect();
            if subs.is_empty() {
                subs.push("")
            }
            let limit = limit.div_ceil(subs.len());
            for &sub in &subs {
                match self
                    .read(Read::Search {
                        sub,
                        query: s(&a["query"]),
                        sort,
                        time,
                        limit,
                        adult,
                    })
                    .await
                {
                    Ok(data) => found.push(data),
                    Err(e) if subs.len() == 1 => return Err(e),
                    Err(_) => (),
                }
            }
            if found.is_empty() {
                return Err(format!(
                    "Search failed for all subreddits: {}",
                    subs.join(", ")
                ));
            }
        }
        let author = contract::prefix(s(&a["author"]), &["u/", "/u/"]);
        let flair = s(&a["flair"]).to_lowercase();
        let mut hidden = 0;
        let mut total = 0;
        let mut posts = vec![];
        for p in found.iter().flat_map(arr) {
            if self.mode.hides(a, &p["over_18"]) {
                hidden += 1;
                continue;
            }
            total += 1;
            if !author.is_empty() && !s(&p["author"]).eq_ignore_ascii_case(author)
                || !s(&p["link_flair_text"]).to_lowercase().contains(&flair)
            {
                continue;
            }
            posts.push(post(p, 500, false, browse))
        }
        let count = posts.len();
        let mut out = if browse {
            json!({"posts":posts,"total_posts":count,"data_source":"api"})
        } else {
            json!({"results":posts,"total_results":count})
        };
        if hidden > 0 {
            out["nsfw_hidden"] = json!(hidden);
            let what = if hidden == 1 {
                "post was"
            } else {
                "posts were"
            };
            let msg = if self.mode == Mode::Never {
                format!("{hidden} {what} left out as NSFW or not marked either way.")
            } else {
                format!("{hidden} NSFW {what} left out.")
            };
            note(&mut out, &format!("{msg} {}", self.mode.hint()))
        } else if !browse && !adult && total == 0 {
            note(
                &mut out,
                &format!(
                    "No posts came back. NSFW posts are left out of search, and a search inside an NSFW subreddit returns nothing without them. {}",
                    self.mode.hint()
                ),
            )
        }
        if count < total {
            let filters = ["author", "flair"]
                .into_iter()
                .filter(|k| !s(&a[*k]).is_empty())
                .collect::<Vec<_>>()
                .join(" and ");
            out["filter_note"] = json!(format!(
                "{total} posts matched the query; {count} remained after applying the {filters} filter locally. Reddit applies the limit before this filter, so more matches may exist beyond the first {total} results."
            ))
        }
        if a["include_subreddit_info"] == true
            && let Ok(d) = self.read(Read::About(sub)).await
        {
            if self.mode.locked(&d["over18"]) {
                note(
                    &mut out,
                    &format!(
                        "Subreddit info was left out: the subreddit is NSFW or not marked either way. {}",
                        contract::NEVER
                    ),
                )
            } else {
                let description = if s(&d["public_description"]).is_empty() {
                    &d["description"]
                } else {
                    &d["public_description"]
                };
                out["subreddit_info"] = json!({
                    "name": d["display_name"], "subscribers": d["subscribers"],
                    "description": description, "type": d["subreddit_type"],
                    "created": iso(n(&d["created_utc"]).saturating_mul(1000)),
                    "nsfw": d["over18"]
                });
            }
        }
        Ok(out)
    }

    pub async fn find(&mut self, a: &V) -> Res<V> {
        let mut seen = HashSet::new();
        let mut candidates = vec![];
        let mut missing = vec![];
        for candidate in arr(&a["candidates"]).iter().map(s) {
            if seen.insert(candidate.to_lowercase()) {
                if re!(r"^[a-zA-Z0-9_]{2,21}$").is_match(candidate) {
                    candidates.push(candidate.to_owned())
                } else {
                    missing.push(candidate.to_owned())
                }
            }
        }
        let query = s(&a["query"]);
        let limit = size(a, "limit");
        let search = self
            .provider
            .read(Read::Find {
                query,
                limit: (limit * 3).min(100),
                adult: self.mode.include(a),
            })
            .await;
        let names = if candidates.is_empty() {
            None
        } else {
            Some(self.provider.read(Read::Names(&candidates)).await)
        };
        let mut notes = vec![];
        let page = match search {
            Ok(p) => p,
            Err(e) if matches!(names, Some(Ok(_))) => {
                notes.push(format!(
                    "Reddit's subreddit search failed, so only your candidates are reported ({e})."
                ));
                Page::new(json!([]))
            }
            Err(e) => return Err(e),
        };
        let mut unavailable = vec![];
        let mut shown = vec![];
        let mut hidden_names = vec![];
        let mut hidden = 0;
        let mut small = 0;
        let mut suggestions = 0;
        let lookup_failed = matches!(names, Some(Err(_)));
        if lookup_failed {
            notes.push("Reddit's name check failed. Candidates with confirmed_exists false were not checked.".into())
        }
        let names = names.and_then(Result::ok);
        let mut rows = vec![];
        for name in &candidates {
            let direct = names.as_ref().and_then(|p| lookup(p, name));
            if let Some(row) = direct.or_else(|| lookup(&page, name)) {
                rows.push((row, true))
            } else if lookup_failed {
                shown.push(json!({"name":name,"url":null,"title":null,"description":null,"subscribers":null,"subscribers_as_of":null,"type":null,"nsfw":null,"source":"assistant","confirmed_exists":false}))
            } else {
                missing.push(name.clone())
            }
        }
        for d in arr(&page.data) {
            let name = s(&d["display_name"]);
            if !name.is_empty() && seen.insert(name.to_lowercase()) {
                rows.push(((d, &page.fetched), false))
            }
        }
        for ((d, when), candidate) in rows {
            let name = s(&d["display_name"]);
            let reason = if d["subreddit_type"] == "private" {
                Some("private")
            } else if d["quarantine"] == true || d.get("quarantine_message").is_some() {
                Some("quarantined")
            } else if d["subscribers"].is_null() && d["over18"].is_null() {
                Some("banned_or_restricted")
            } else {
                None
            };
            if let Some(reason) = reason {
                if candidate {
                    unavailable.push(json!({"name":name,"reason":reason}))
                }
                continue;
            }
            if self.mode.hides(a, &d["over18"]) {
                hidden += 1;
                if candidate {
                    hidden_names.push(name)
                }
                continue;
            }
            if !candidate {
                if d["subscribers"].is_number() && n(&d["subscribers"]) < n(&a["min_subscribers"]) {
                    small += 1;
                    continue;
                }
                if suggestions >= limit {
                    continue;
                }
                suggestions += 1;
            }
            let desc = s(&d["public_description"]).trim();
            shown.push(json!({
                "name": name, "url": format!("https://www.reddit.com/r/{}/", enc(name)),
                "title": d["title"].as_str().filter(|v| !v.is_empty()),
                "description": (!desc.is_empty()).then(|| cut(desc, 300)),
                "subscribers": d["subscribers"], "subscribers_as_of": when,
                "type": d["subreddit_type"], "nsfw": d["over18"].as_bool(),
                "source": if candidate { "assistant" } else { "reddit_search" },
                "confirmed_exists": true
            }));
        }
        let mut result = json!({"results":shown,"total_results":shown.len(),"not_found":missing,"unavailable":unavailable,"nsfw_hidden":hidden,"small_hidden":small});
        if !hidden_names.is_empty() {
            result["nsfw_hidden_candidates"] = json!(hidden_names)
        }
        if !missing.is_empty() {
            notes.push("The names in not_found were invalid or returned nothing. Do not browse or search them.".into())
        }
        if !unavailable.is_empty() {
            notes.push("The names in unavailable exist but cannot be read with these credentials. Do not browse or search them.".into())
        }
        if suggestions == 0 && small > 0 {
            notes.push(format!("Reddit's search returned {small} small subreddits. Lower min_subscribers only if the user wants niche communities."))
        } else if query.split_whitespace().count() > 5 || suggestions == 0 {
            notes.push(
                "Reddit matches words. Try 2 to 4 keywords or pass likely names as candidates."
                    .into(),
            )
        }
        if self.mode == Mode::Never && (hidden > 0 || a["include_nsfw"] == true) {
            notes.push(format!(
                "Subreddits that are NSFW or not marked either way are left out. {}",
                self.mode.hint()
            ))
        }
        if !notes.is_empty() {
            result["note"] = json!(notes.join(" "))
        }
        Ok(result)
    }

    pub async fn user(&mut self, a: &V) -> Res<V> {
        let user = s(&a["username"]);
        let period = s(&a["time_range"]);
        let profile = self.read(Read::User(user)).await?;
        let mut history = [vec![], vec![]];
        let mut hidden = 0;
        let mut fallback = false;
        for (i, k) in ["posts_limit", "comments_limit"].iter().enumerate() {
            let limit = size(a, k);
            if limit == 0 {
                continue;
            }
            let request = |period| Read::History {
                user,
                period,
                limit,
                comments: i == 1,
            };
            let mut page = self.read(request(period)).await?;
            if arr(&page).is_empty() && period != "all" {
                page = self.read(request("all")).await?;
                fallback = true
            }
            for item in arr(&page) {
                if self.mode.locked(&item["over_18"]) {
                    hidden += 1
                } else {
                    history[i].push(item.clone())
                }
            }
        }
        let link = n(&profile["link_karma"]);
        let comment = n(&profile["comment_karma"]);
        let mut out = json!({"username":profile["name"],"accountAge":"Unknown","karma":{"link":link,"comment":comment,"total":link.saturating_add(comment)}});
        let [posts, comments] = history;
        let now = chrono::Utc::now().timestamp() as f64;
        if n(&a["posts_limit"]) > 0 {
            let years = (now - n(&profile["created_utc"]) as f64) / 31536000.;
            out["accountAge"] = json!(if years > 1. {
                format!("{} years", years.floor())
            } else {
                format!("{} months", (years * 12.).floor())
            });
            let mut activity: Vec<V> = vec![];
            let mut interests = vec![];
            let mut recent = vec![];
            for p in posts {
                let sub = p["subreddit"].as_str().unwrap_or("unknown");
                let score = n(&p["score"]);
                if let Some(stat) = activity.iter_mut().find(|v| v["name"] == sub) {
                    stat["posts"] = json!(n(&stat["posts"]) + 1);
                    stat["karma"] = json!(n(&stat["karma"]).saturating_add(score));
                } else {
                    activity.push(json!({"name":sub,"posts":1,"karma":score}));
                    for (category, keywords) in CATEGORIES {
                        if !interests.contains(category)
                            && keywords
                                .split_whitespace()
                                .any(|k| sub.to_lowercase().contains(k))
                        {
                            interests.push(*category)
                        }
                    }
                }
                let mut item = select(&p, "id title score author subreddit");
                item["comments"] = p["num_comments"].clone();
                item["insight"] = json!(insight(&p, now));
                item["url"] = json!(format!("https://reddit.com{}", s(&p["permalink"])));
                item["created"] = json!(iso(n(&p["created_utc"]).saturating_mul(1000)));
                recent.push(item)
            }
            activity.sort_by_key(|x| std::cmp::Reverse(n(&x["karma"])));
            activity.truncate(size(a, "top_subreddits_limit"));
            out["topSubreddits"] = json!(activity);
            out["interests"] = json!(interests);
            out["recentPosts"] = json!(recent)
        }
        if !comments.is_empty() {
            let mut recent = vec![];
            for c in comments {
                let body = s(&c["body"]);
                if n(&a["posts_limit"]) == 0 && (s(&c["id"]).is_empty() || body.is_empty()) {
                    continue;
                }
                let mut preview = cut(body, 200);
                if preview.len() < body.len() {
                    preview.push_str("...")
                }
                recent.push(json!({
                    "id": c["id"], "body": preview, "score": n(&c["score"]),
                    "subreddit": c["subreddit"].as_str().unwrap_or("unknown"),
                    "postTitle": c["link_title"].as_str().unwrap_or("deleted"),
                    "created": iso(n(&c["created_utc"]).saturating_mul(1000)),
                    "url": c["permalink"].as_str().map(|p| format!("https://reddit.com{p}"))
                }));
            }
            out["recentComments"] = V::Array(recent);
        }
        if fallback {
            out["timeRangeNote"] = json!(format!(
                "No posts found in the last {period}, showing all recent posts instead"
            ))
        }
        if hidden > 0 {
            out["nsfwHidden"] = json!(hidden);
            out["nsfwNote"] = json!(format!(
                "{hidden} {} left out of this user's posts and comments as NSFW or not marked either way. {}",
                if hidden == 1 {
                    "item was"
                } else {
                    "items were"
                },
                contract::NEVER
            ))
        }
        Ok(out)
    }
}
fn lookup<'a>(page: &'a Page, name: &str) -> Option<(&'a V, &'a String)> {
    arr(&page.data)
        .iter()
        .find(|d| s(&d["display_name"]).eq_ignore_ascii_case(name))
        .map(|d| (d, &page.fetched))
}

const CATEGORIES: &[(&str, &str)] = &[
    (
        "Technology",
        "programming javascript python webdev tech coding linux android apple",
    ),
    (
        "Gaming",
        "gaming games pcgaming ps4 ps5 xbox nintendo steam",
    ),
    (
        "Science",
        "science physics chemistry biology space astronomy",
    ),
    (
        "Finance",
        "investing stocks wallstreetbets cryptocurrency bitcoin finance",
    ),
    ("Sports", "sports nba nfl soccer football baseball hockey"),
    (
        "Entertainment",
        "movies television music books netflix anime",
    ),
    ("News", "news worldnews politics economics"),
    ("Lifestyle", "food cooking fitness health fashion travel"),
];

fn insight(p: &V, now: f64) -> &'static str {
    let score = n(&p["score"]);
    let ratio = n(&p["num_comments"]) as f64 / if score == 0 { 1. } else { score as f64 };
    if ratio > 0.5 {
        "🔥 Controversial - high discussion ratio"
    } else if score as f64 * 3600. / (now - n(&p["created_utc"]) as f64) > 1000. {
        "🚀 Viral - gaining traction rapidly"
    } else if score > 10000 {
        "⭐ Mega-hit post"
    } else if score > 1000 {
        "📈 Popular post"
    } else if p["is_video"] == true {
        "🎥 Video content"
    } else if p["stickied"] == true {
        "📌 Pinned by moderators"
    } else if p["distinguished"].is_string() {
        "👮 Official post"
    } else if ratio > 0.2 {
        "💬 Discussion-heavy"
    } else {
        "📄 Standard post"
    }
}

use crate::*;
use std::collections::HashSet;

fn reddit_url(raw: &str) -> Res<Url> {
    let raw = raw.trim();
    let full = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let u = Url::parse(&full).map_err(|_| "Invalid Reddit URL")?;
    if !matches!(u.scheme(), "https" | "http")
        || !u
            .host_str()
            .is_some_and(|h| h == "redd.it" || h == "reddit.com" || h.ends_with(".reddit.com"))
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return Err("Invalid Reddit URL host".into());
    }
    Ok(u)
}
struct Target {
    sub: String,
    id: String,
    comment: Option<String>,
}
fn parse(u: &Url, writing: bool) -> Res<Target> {
    let bad = "Invalid Reddit URL format. Pass a full post URL or an ID.";
    let path = u.path();
    if u.host_str() == Some("redd.it") {
        if writing {
            return Err(
                "Short links are ambiguous. Pass the full URL, post_id or comment_id.".into(),
            );
        }
        let m = re!(r"(?i)^/([a-z0-9]{2,13})(?:\.[a-z]+)?/?$")
            .captures(path)
            .ok_or(bad)?;
        return Ok(Target {
            sub: String::new(),
            id: m[1].into(),
            comment: None,
        });
    }
    let pattern = if writing {
        re!(
            r"(?i)^/(?:(?:r/([a-z0-9_]{2,21})|user/([a-z0-9_-]{3,20}))/)?comments/([a-z0-9]{2,13})(?:/[^/]*(?:/([a-z0-9]{2,13}))?)?/?$"
        )
    } else {
        re!(
            r"(?i)^/(?:(?:r/(u_[a-z0-9_-]{3,20}|[a-z0-9_]+)|(?:user|u)/([a-z0-9_-]{3,20}))/comments|comments|gallery)/([a-z0-9]{2,13})(?:\.[a-z]+)?(?:/|$)"
        )
    };
    let m = pattern.captures(path).ok_or(bad)?;
    let sub = if let Some(name) = m.get(1) {
        contract::subreddit(name.as_str(), false)?
    } else if let Some(user) = m.get(2) {
        format!("u_{}", user.as_str())
    } else {
        String::new()
    };
    Ok(Target {
        sub,
        id: m[3].to_owned(),
        comment: m.get(4).map(|v| v.as_str().to_owned()),
    })
}
pub fn comment_target(a: &V) -> Res<String> {
    match (
        a["post_id"].as_str(),
        a["comment_id"].as_str(),
        a["url"].as_str(),
    ) {
        (Some(id), None, None) => Ok(format!("t3_{id}")),
        (None, Some(id), None) => Ok(format!("t1_{id}")),
        (None, None, Some(raw)) => {
            if raw.contains('\\') || raw.split('/').any(|p| matches!(p, "." | "..")) {
                return Err("Ambiguous Reddit URL".into());
            }
            let target = parse(&reddit_url(raw)?, true)?;
            Ok(if let Some(id) = target.comment {
                format!("t1_{id}")
            } else {
                format!("t3_{}", target.id)
            })
        }
        _ => Err("Provide exactly one target: post_id, comment_id or url.".into()),
    }
}
impl<P: Provider> Service<P> {
    pub async fn thread(&mut self, a: &V, images: bool) -> Res<V> {
        let (mut sub, id) = if !s(&a["url"]).is_empty() {
            let mut u = reddit_url(s(&a["url"]))?;
            if let Some(m) =
                re!(r"(?i)^/r/(u_[a-z0-9_-]{3,20}|[a-z0-9_]+)/s/([a-z0-9_]+)/?$").captures(u.path())
            {
                if !matches!(
                    u.host_str(),
                    Some(
                        "reddit.com"
                            | "www.reddit.com"
                            | "m.reddit.com"
                            | "old.reddit.com"
                            | "new.reddit.com"
                            | "np.reddit.com"
                    )
                ) {
                    return Err("Invalid share host".into());
                }
                let sub = contract::subreddit(&m[1], false)?;
                let resolved = self
                    .read(Read::Share {
                        sub: &sub,
                        code: &m[2],
                    })
                    .await?;
                u = reddit_url(s(&resolved))?;
                if !u.path().contains("/comments/") {
                    return Err("Share link did not resolve to a post".into());
                }
            }
            let t = parse(&u, false)?;
            (t.sub, t.id)
        } else if let Some(id) = a["post_id"].as_str() {
            (s(&a["subreddit"]).to_owned(), id.to_owned())
        } else {
            return Err("Provide either url OR post_id".into());
        };
        if sub.is_empty() {
            let info = self.read(Read::Info(&id)).await?;
            sub =
                contract::subreddit(s(&info["subreddit"]), false).map_err(|_| "Post not found")?;
        }
        let (limit, depth, sort) = if images {
            (
                if a["include_comments"] == true {
                    100
                } else {
                    20
                },
                3,
                "best",
            )
        } else {
            (
                n(&a["comment_limit"]) as usize,
                n(&a["comment_depth"]) as usize,
                s(&a["comment_sort"]),
            )
        };
        let thread = self
            .read(Read::Thread {
                sub: &sub,
                id: &id,
                limit,
                depth,
                sort,
            })
            .await?;
        let post = &thread["post"];
        if !post.is_object() {
            return Err("Reddit returned no post for that id".into());
        }
        if self.mode.locked(&post["over_18"]) {
            return Err(format!(
                "{} {}",
                if post["over_18"] == true {
                    "This post is marked NSFW."
                } else {
                    "Reddit did not say whether this post is NSFW."
                },
                contract::NEVER
            ));
        }
        Ok(thread)
    }
}

#[derive(Default)]
struct Tree {
    total: usize,
    links: Vec<String>,
    seen: HashSet<String>,
}
impl Tree {
    fn visit(&mut self, items: &V, a: &V) -> Vec<V> {
        let mut nodes = vec![];
        for c in arr(items) {
            self.total += 1;
            let body = s(&c["body"]);
            if a["extract_links"] == true {
                for url in links::extract(body) {
                    if self.seen.insert(url.clone()) {
                        self.links.push(url)
                    }
                }
            }
            let text = cut(body, n(&a["max_comment_chars"]) as usize);
            let mut node = select(c, "id author score created_utc depth");
            if text.len() < body.len() {
                node["body_truncated"] = json!(true)
            }
            node["body"] = json!(text);
            node["permalink"] = json!(format!("https://reddit.com{}", s(&c["permalink"])));
            node["is_op"] = json!(c["is_submitter"] == true);
            node["replies"] = V::Array(self.visit(&c["replies"], a));
            nodes.push(node)
        }
        nodes
    }
}
pub fn details(thread: &V, a: &V) -> V {
    let mut tree = Tree::default();
    let mut nodes = tree.visit(&thread["comments"], a);
    nodes.truncate(n(&a["max_top_comments"]) as usize);
    let mut result = json!({"post":reads::post(&thread["post"],n(&a["max_content_chars"]) as usize,true,false),"top_comments":nodes,"total_comments":tree.total});
    if a["extract_links"] == true {
        result["extracted_links"] = json!(tree.links)
    }
    result
}

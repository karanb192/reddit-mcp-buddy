use crate::*;
use std::sync::LazyLock;

pub static CONTRACT: LazyLock<V> =
    LazyLock::new(|| serde_json::from_str(include_str!("../contract.json")).unwrap());
pub fn tools(write: bool) -> &'static [V] {
    static READ_ONLY: LazyLock<Vec<V>> = LazyLock::new(|| {
        arr(&CONTRACT["tools"])
            .iter()
            .filter(|t| arr(&CONTRACT["readOnly"]).contains(&t["name"]))
            .cloned()
            .collect()
    });
    if write {
        arr(&CONTRACT["tools"])
    } else {
        &READ_ONLY
    }
}

pub fn too_large(v: &V) -> bool {
    let mut stack = vec![v];
    let mut count = 0;
    while let Some(v) = stack.pop() {
        match v {
            V::Object(o) => {
                count += o.len();
                if count > 1000 {
                    return true;
                }
                stack.extend(o.values());
            }
            V::Array(a) => {
                count += a.len();
                if count > 1000 {
                    return true;
                }
                stack.extend(a);
            }
            _ => (),
        }
    }
    false
}

fn valid(v: &V, schema: &V) -> bool {
    let between = |n: f64, min: &str, max: &str| {
        n >= schema[min].as_f64().unwrap_or(f64::MIN)
            && n <= schema[max].as_f64().unwrap_or(f64::MAX)
    };
    if schema["enum"].is_array() && !arr(&schema["enum"]).contains(v) {
        return false;
    }
    match s(&schema["type"]) {
        "string" => v
            .as_str()
            .is_some_and(|t| between(t.encode_utf16().count() as f64, "minLength", "maxLength")),
        "boolean" => v.is_boolean(),
        "integer" | "number" => v.as_f64().is_some_and(|n| {
            between(n, "minimum", "maximum") && (schema["type"] == "number" || n.fract() == 0.)
        }),
        "array" => v.as_array().is_some_and(|a| {
            between(a.len() as f64, "minItems", "maxItems")
                && a.iter().all(|x| valid(x, &schema["items"]))
        }),
        _ => schema == &json!({}),
    }
}
pub fn prefix<'a>(value: &'a str, prefixes: &[&str]) -> &'a str {
    let text = value.trim();
    for prefix in prefixes {
        if text
            .get(..prefix.len())
            .is_some_and(|x| x.eq_ignore_ascii_case(prefix))
        {
            return &text[prefix.len()..];
        }
    }
    text
}
pub fn subreddit(name: &str, writing: bool) -> Res<String> {
    let sub = prefix(name, &["r/", "/r/"]);
    let plain = sub
        .split('+')
        .all(|x| re!(r"^[a-zA-Z0-9_]{2,21}$").is_match(x));
    if !plain && !re!(r"^u_[a-zA-Z0-9_-]{3,20}$").is_match(sub) {
        return Err("Invalid subreddit name".into());
    }
    if writing
        && (sub.contains('+') || matches!(sub.to_ascii_lowercase().as_str(), "all" | "popular"))
    {
        return Err("Name one specific subreddit to post to".into());
    }
    Ok(sub.to_owned())
}
pub fn id(raw: &str, kind: &str) -> Res<String> {
    let v = prefix(raw, &[kind]);
    if !re!(r"^[A-Za-z0-9]{2,13}$").is_match(v) {
        return Err("Expected a 2-13 character alphanumeric ID".into());
    }
    Ok(v.to_owned())
}

pub fn parse(name: &str, input: &V, write: bool) -> Res<V> {
    let tool = tools(write)
        .iter()
        .find(|t| t["name"] == name)
        .ok_or_else(|| format!("Unknown tool: {name}"))?;
    if !input.is_object() {
        return Err("Expected tool arguments".into());
    }
    let schema = &tool["inputSchema"];
    let mut a = json!({});
    for (k, field) in schema["properties"].as_object().unwrap() {
        let Some(mut v) = input.get(k).or_else(|| field.get("default")).cloned() else {
            if arr(&schema["required"]).iter().any(|r| r == k) {
                return Err(format!("Missing {k}"));
            }
            continue;
        };
        if (k == "title" || (name == "find_subreddits" && k == "query")) && v.is_string() {
            v = json!(s(&v).trim())
        }
        if !valid(&v, field) {
            return Err(format!("Invalid {k}"));
        }
        match k.as_str() {
            "subreddit" => {
                v = json!(subreddit(
                    s(&v),
                    matches!(name, "create_post" | "subreddit_rules")
                )?)
            }
            "subreddits" | "candidates" => {
                for sub in v.as_array_mut().unwrap() {
                    *sub = if k == "candidates" {
                        json!(prefix(s(sub), &["r/", "/r/"]))
                    } else {
                        json!(subreddit(s(sub), false)?)
                    };
                }
            }
            "username" => {
                let user = prefix(s(&v), &["/u/", "u/", "/user/", "user/"]);
                if !re!(r"^[a-zA-Z0-9_-]{3,20}$").is_match(user) {
                    return Err("Invalid username".into());
                }
                v = json!(user)
            }
            "post_id" => v = json!(id(s(&v), "t3_")?),
            "comment_id" => v = json!(id(s(&v), "t1_")?),
            "text" if s(&v).trim().is_empty() => return Err("Comment text cannot be empty".into()),
            "link_url"
                if !Url::parse(s(&v))
                    .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host()) =>
            {
                return Err("link_url must be a full http(s) URL".into());
            }
            _ => (),
        }
        a[k] = v;
    }
    Ok(a)
}

pub const NEVER: &str = "This server is set to never return NSFW content (REDDIT_BUDDY_NSFW).";
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Ask,
    Never,
    Always,
}
impl Mode {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_lowercase().as_str() {
            "" | "ask" => Self::Ask,
            "always" => Self::Always,
            v if v.starts_with("\u{24}{") => Self::Ask,
            "never" => Self::Never,
            _ => {
                eprintln!("Invalid REDDIT_BUDDY_NSFW setting. Hiding NSFW and unmarked content.");
                Self::Never
            }
        }
    }
    pub fn include(self, a: &V) -> bool {
        self != Self::Never && a["include_nsfw"].as_bool().unwrap_or(self == Self::Always)
    }
    pub fn locked(self, mark: &V) -> bool {
        self == Self::Never && mark != false
    }
    pub fn hides(self, a: &V, mark: &V) -> bool {
        self.locked(mark) || (!self.include(a) && mark == true)
    }
    pub fn hint(self) -> String {
        if self == Self::Never {
            format!("{NEVER} include_nsfw has no effect.")
        } else {
            "Set include_nsfw true only if the user asks for NSFW content.".into()
        }
    }
}

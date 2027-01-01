use crate::*;
use ImageError::{Large, Limited, Other};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashSet;

pub const MAX: usize = 11 * 1024 * 1024 / 4;
pub fn allowed(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_none()
            && matches!(
                u.host_str(),
                Some("i.redd.it" | "preview.redd.it" | "external-preview.redd.it")
            )
    })
}
fn key(raw: &str) -> String {
    raw.split('?').next().unwrap_or_default().to_owned()
}

struct Size {
    url: String,
    width: i64,
    height: i64,
}
impl Size {
    fn new(url: &str, data: &V) -> Self {
        Self {
            url: url.replace("&amp;", "&"),
            width: n(&data["width"]).max(n(&data["x"])),
            height: n(&data["height"]).max(n(&data["y"])),
        }
    }
}
struct Candidate {
    meta: V,
    sizes: Vec<Size>,
}
#[derive(Default)]
struct Collection {
    items: Vec<Candidate>,
    skipped: Vec<V>,
    count: usize,
}
impl Collection {
    fn skip(&mut self, url: &str, reason: &str) {
        self.count += 1;
        if self.skipped.len() < 20 {
            self.skipped
                .push(json!({"url":cut(url,512),"reason":cut(reason,300)}))
        }
    }
    fn add(&mut self, meta: V, mut sizes: Vec<Size>) {
        let mut seen = HashSet::new();
        sizes.retain(|r| r.url.len() <= 4096 && allowed(&r.url) && seen.insert(r.url.clone()));
        if !sizes.is_empty() {
            self.items.push(Candidate { meta, sizes })
        }
    }
    fn metadata(&mut self, d: &V, meta: &V) {
        let Some(data) = d["media_metadata"].as_object() else {
            return;
        };
        let order: Vec<_> = if let Some(items) = d["gallery_data"]["items"].as_array() {
            items
                .iter()
                .map(|v| (s(&v["media_id"]), s(&v["caption"])))
                .collect()
        } else {
            data.keys().map(|k| (k.as_str(), "")).collect()
        };
        for (id, caption) in order {
            let Some(m) = data.get(id) else { continue };
            if !matches!(s(&m["status"]), "" | "valid") || m["e"] != "Image" {
                self.skip(id, "Media is unavailable or not a still image");
                continue;
            }
            let mut fields = meta.clone();
            if !caption.is_empty() {
                fields["caption"] = json!(cut(caption, 512))
            }
            let sizes = std::iter::once(&m["s"])
                .chain(arr(&m["p"]))
                .map(|v| Size::new(s(&v["u"]), v))
                .collect();
            self.add(fields, sizes);
        }
    }
    fn linked(&mut self, text: &str, meta: V, start: usize, mode: Mode) {
        let covered: HashSet<_> = self.items[start..]
            .iter()
            .flat_map(|c| c.sizes.iter().map(|r| key(&r.url)))
            .collect();
        let mut seen = HashSet::new();
        for m in re!(r#"(?i)https://(?:i|preview|external-preview)\.redd\.it/[^\s)\]>"']+"#)
            .find_iter(text)
        {
            let url = m
                .as_str()
                .trim_end_matches(['.', ',', ';'])
                .replace("&amp;", "&");
            if url.len() > 512 || covered.contains(&key(&url)) || !seen.insert(url.clone()) {
                continue;
            }
            if mode == Mode::Never {
                self.skip(
                    &url,
                    &format!(
                        "Linked in the text, so no NSFW mark covers it. {}",
                        contract::NEVER
                    ),
                );
                continue;
            }
            self.add(meta.clone(), vec![Size::new(&url, &V::Null)]);
        }
    }
    fn comments(&mut self, rows: &V, mode: Mode) {
        for c in arr(rows) {
            let start = self.items.len();
            let meta = json!({"found_in":"comment","comment_id":cut(s(&c["id"]),64),"comment_author":cut(s(&c["author"]),64)});
            self.metadata(c, &meta);
            self.linked(s(&c["body"]), meta, start, mode);
            self.comments(&c["replies"], mode)
        }
    }
    fn post(&mut self, p: &V, mode: Mode) {
        let shared = &p["crosspost_parent_list"][0];
        if mode == Mode::Never && !safe_chain(p) {
            self.skip(
                "",
                "Crosspost images withheld. The shared post is NSFW or missing its mark.",
            );
            return;
        }
        let media = |v: &V| v["media_metadata"].is_object() || v["gallery_data"].is_object();
        let d = if shared.is_object() && !media(p) && (media(shared) || p["preview"].is_null()) {
            shared
        } else {
            p
        };
        self.metadata(
            d,
            &json!({"found_in":if d["gallery_data"].is_object(){"gallery"}else{"selftext"}}),
        );
        let raw = s(&d["url"]).replace("&amp;", "&");
        if d["is_gallery"] != true
            && (d["post_hint"] == "image"
                || re!(r"(?i)\.(png|jpe?g|webp|gif)($|\?)").is_match(&raw))
        {
            let preview = &d["preview"]["images"][0];
            let source = &preview["source"];
            let mut sizes = vec![Size::new(&raw, source)];
            sizes.extend(
                std::iter::once(source)
                    .chain(arr(&preview["resolutions"]))
                    .map(|v| Size::new(s(&v["url"]), v)),
            );
            let count = self.items.len();
            self.add(json!({"found_in":"post"}), sizes);
            if self.items.len() == count {
                self.skip(&raw, "Not a Reddit image host")
            }
        }
        self.linked(s(&d["selftext"]), json!({"found_in":"selftext"}), 0, mode)
    }
}
fn safe_chain(mut p: &V) -> bool {
    for _ in 0..8 {
        let next = &p["crosspost_parent_list"][0];
        if !next.is_object() {
            return p["crosspost_parent"].is_null();
        }
        if next["over_18"] != false {
            return false;
        }
        p = next;
    }
    false
}

impl<P: Provider> Service<P> {
    pub async fn images(&mut self, thread: &V, a: &V) -> Res<(V, Vec<V>)> {
        let post = &thread["post"];
        let mut collection = Collection::default();
        collection.post(post, self.mode);
        if a["include_comments"] == true {
            collection.comments(&thread["comments"], self.mode)
        }
        let mut meta = select(post, "id subreddit title");
        meta["permalink"] = json!(format!("https://reddit.com{}", s(&post["permalink"])));
        let mut summary = json!({"post":meta});
        let mut blocks = vec![];
        let mut returned = vec![];
        let max = n(&a["max_images"]) as usize;
        let width = n(&a["max_width"]);
        let items = std::mem::take(&mut collection.items);
        let mut attempts = max + 8;
        let mut budget = MAX;
        let mut squeezed = None;
        let mut stop = None;
        let mut remaining = items.len();
        let size_note =
            "this call reached its size limit of 2.75 MiB of images. Try a smaller max_width.";
        let attempt_note = "download attempt limit reached";
        for mut item in items {
            if stop.is_some() || blocks.len() >= max {
                break;
            }
            if attempts == 0 {
                stop = Some(attempt_note.to_owned());
                break;
            }
            remaining -= 1;
            item.sizes.sort_by_key(|v| {
                if v.width > width {
                    (1, v.width)
                } else {
                    (0, -v.width)
                }
            });
            let mut cap = squeezed;
            let mut hit = false;
            let mut reason = "total size limit reached".to_owned();
            let mut done = false;
            for r in &item.sizes {
                if cap.is_some_and(|c| r.width == 0 || r.width > c) {
                    continue;
                }
                if budget == 0 {
                    stop = Some(size_note.to_owned());
                    break;
                }
                if attempts == 0 {
                    stop = Some(attempt_note.to_owned());
                    reason = attempt_note.into();
                    break;
                }
                attempts -= 1;
                match self.image(&r.url, budget).await {
                    Ok((bytes, mime)) => {
                        if bytes.len() > budget {
                            return Err("Image exceeds remaining budget".into());
                        }
                        budget -= bytes.len();
                        blocks.push(
                            json!({"type":"image","data":STANDARD.encode(&bytes),"mimeType":mime}),
                        );
                        let m = &mut item.meta;
                        m["index"] = json!(blocks.len());
                        m["bytes"] = json!(bytes.len());
                        m["mime_type"] = json!(mime);
                        m["url"] = json!(r.url);
                        if r.width > 0 {
                            m["width"] = json!(r.width)
                        }
                        if r.height > 0 {
                            m["height"] = json!(r.height)
                        }
                        returned.push(m.take());
                        if hit {
                            squeezed = Some(r.width)
                        }
                        done = true;
                        break;
                    }
                    Err(ImageError::Limited(msg)) => {
                        stop = Some(format!("a rate limit stopped the call. {msg}"));
                        reason = msg;
                        break;
                    }
                    Err(ImageError::Large(bytes)) => {
                        if squeezed.is_some() {
                            stop = Some(size_note.to_owned());
                            break;
                        }
                        cap = Some(r.width - 1);
                        if budget < MAX && bytes.is_none_or(|b| b <= MAX as u64) {
                            hit = true
                        }
                        reason = "image too large for the remaining byte limit".into()
                    }
                    Err(ImageError::Other(msg)) => reason = msg,
                }
                if squeezed.is_some() {
                    break;
                }
            }
            if !done {
                collection.skip(&item.sizes[0].url, &reason);
                if hit {
                    stop.get_or_insert_with(|| size_note.into());
                }
            }
        }
        summary["images_returned"] = json!(blocks.len());
        summary["images"] = json!(returned);
        if remaining > 0 {
            summary["not_fetched"] = json!(remaining);
            summary["note"] = json!(format!(
                "{remaining} more image(s) found but not fetched: {}",
                stop.unwrap_or_else(|| format!("max_images is {max}."))
            ))
        } else if let Some(reason) = stop {
            summary["note"] = json!(format!("Stopped at the last image: {reason}"))
        } else if blocks.is_empty() && collection.count == 0 {
            summary["note"] = json!(if a["include_comments"] == true {
                "No Reddit-hosted images found in this post or its comments."
            } else {
                "No Reddit-hosted images found in this post. Try include_comments for images in the comments."
            })
        }
        if collection.count > 0 {
            summary["skipped"] = json!(collection.skipped)
        }
        if collection.count > 20 {
            summary["skipped_more"] = json!(collection.count - 20)
        }
        Ok((summary, blocks))
    }
}
impl<P: Provider> Service<P> {
    pub async fn image(&mut self, url: &str, budget: usize) -> Image {
        self.provider.require().map_err(Other)?;
        let mut current = url.to_owned();
        for _ in 0..=3 {
            if !allowed(&current) {
                return Err(Other("not a Reddit image host".into()));
            }
            self.provider.charge().map_err(Limited)?;
            let bytes = match self.provider.image_step(&current, budget).await? {
                ImageStep::Redirect(next) => {
                    current = next;
                    continue;
                }
                ImageStep::Bytes(bytes) if bytes.len() <= budget => bytes,
                ImageStep::Bytes(_) => return Err(Large(None)),
            };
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
}

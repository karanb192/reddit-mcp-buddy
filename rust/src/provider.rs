use crate::*;

/// Record contract for Page.data. Omit unavailable fields. Never infer a safe mark.
///
/// Browse, Search and post History return arrays of posts. Fields are id, title, author,
/// score, upvote_ratio, num_comments, created_utc, url, subreddit, is_video, link_flair_text,
/// selftext, is_self, locked, stickied, distinguished, over_18 and permalink. Info returns one post, including
/// removed_by_category. Share returns the resolved URL. Thread returns {post, comments}.
/// Image fields on posts are post_hint, is_gallery, gallery_data.items (media_id, caption),
/// media_metadata (e, status, s, p with u/x/y), preview.images (source and resolutions
/// with url/width/height), crosspost_parent and crosspost_parent_list (posts).
/// Comments have id, body, author, score, created_utc, depth, permalink, is_submitter
/// and replies (an array of comments). Comment History is a flat array with subreddit,
/// link_title and its own over_18 mark. User has name, created_utc, link_karma, comment_karma.
///
/// Find and Names return arrays of communities. About and Capabilities return one.
/// Fields are display_name, title, public_description, description, subscribers, over18,
/// created_utc, subreddit_type, quarantine, submission_type, submit_text, restrict_posting,
/// allow_images, allow_videos, allow_galleries and allow_polls.
/// Rules returns short_name and description per rule. Flairs returns id, text, mod_only,
/// text_editable per flair. Requirements returns the posting policy with body_restriction_policy,
/// title_text_min_length, title_text_max_length, title_required_strings, title_blacklisted_strings,
/// title_regexes, is_flair_required, domain_whitelist and domain_blacklist.
pub enum Read<'a> {
    Browse {
        sub: &'a str,
        sort: &'a str,
        time: &'a str,
        limit: usize,
    },
    Search {
        sub: &'a str,
        query: &'a str,
        sort: &'a str,
        time: &'a str,
        limit: usize,
        adult: bool,
    },
    About(&'a str),
    Find {
        query: &'a str,
        limit: usize,
        adult: bool,
    },
    Names(&'a [String]),
    User(&'a str),
    History {
        user: &'a str,
        comments: bool,
        period: &'a str,
        limit: usize,
    },
    Share {
        sub: &'a str,
        code: &'a str,
    },
    Info(&'a str),
    Thread {
        sub: &'a str,
        id: &'a str,
        limit: usize,
        depth: usize,
        sort: &'a str,
    },
    Capabilities(&'a str),
    Rules(&'a str),
    Requirements(&'a str),
    Flairs(&'a str),
}
pub enum Content<'a> {
    Text(Option<&'a str>),
    Link(&'a str),
}
pub struct Post<'a> {
    pub subreddit: &'a str,
    pub title: &'a str,
    pub content: Content<'a>,
    pub flair_id: Option<&'a str>,
    pub flair_text: Option<&'a str>,
    pub resubmit: bool,
    pub nsfw: Option<bool>,
    pub spoiler: Option<bool>,
    pub send_replies: bool,
}
pub enum Submission<'a> {
    Post(Post<'a>),
    Comment { target: &'a str, text: &'a str },
}
#[derive(Clone)]
pub struct Page {
    pub data: V,
    pub fetched: String,
}
impl Page {
    pub fn new(data: V) -> Self {
        Self {
            data,
            fetched: iso(chrono::Utc::now().timestamp_millis()),
        }
    }
}
#[derive(Debug)]
pub enum ImageError {
    Limited(String),
    Large(Option<u64>),
    Other(String),
}
pub enum ImageStep {
    Redirect(String),
    Bytes(Vec<u8>),
}
pub type Image = Result<(Vec<u8>, &'static str), ImageError>;
pub const INACCESSIBLE: &str = "Content is private, restricted or unavailable";

pub fn write_scopes(scope: &str) -> bool {
    ["identity", "read", "submit", "flair"]
        .iter()
        .all(|k| scope.split_whitespace().any(|v| v == "*" || v == *k))
}

pub trait Provider: Send {
    fn require(&self) -> Res<()>;
    fn limit(&self) -> usize;
    /// Expected username for environment user grants only. Empty when unspecified.
    fn env_user(&self) -> Option<&str>;
    fn identity(&mut self) -> impl Future<Output = Res<String>> + Send;
    fn scopes(&self) -> &str;
    fn charge(&mut self) -> Res<()>;
    fn read(&mut self, request: Read<'_>) -> impl Future<Output = Res<Page>> + Send;
    /// One unauthenticated, bounded download. Return redirects without following them.
    fn image_step(
        &mut self,
        url: &str,
        budget: usize,
    ) -> impl Future<Output = Result<ImageStep, ImageError>> + Send;
    /// Return {post_id, url} or {comment_id, permalink}. Never retry a submission.
    fn publish(&mut self, submission: Submission<'_>) -> impl Future<Output = Res<V>> + Send;
}

pub struct Service<P> {
    acting: Option<String>,
    pub provider: P,
    pub mode: Mode,
    pub gate: write::Gate,
}
impl<P: Provider> Service<P> {
    pub fn new(provider: P, mode: Mode, gate: write::Gate) -> Self {
        Self {
            provider,
            mode,
            gate,
            acting: None,
        }
    }
    pub fn writer(&self) -> Option<&str> {
        self.acting.as_deref()
    }
    pub async fn enable(&mut self, stdio: bool, requested: bool) {
        self.acting = None;
        if !stdio || !requested || self.provider.require().is_err() {
            return;
        }
        let Some(expected) = self.provider.env_user().map(str::to_owned) else {
            return;
        };
        let Ok(name) = self.provider.identity().await else {
            return;
        };
        if !name.is_empty()
            && (expected.is_empty() || name.eq_ignore_ascii_case(&expected))
            && write_scopes(self.provider.scopes())
        {
            self.acting = Some(name)
        }
    }
    pub async fn read(&mut self, request: Read<'_>) -> Res<V> {
        Ok(self.provider.read(request).await?.data)
    }
}

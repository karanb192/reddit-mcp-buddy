use crate::*;

// Provider results use Reddit content fields, independent of request URLs, grants and response envelopes.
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
pub enum Submission<'a> {
    Post(&'a V),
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
pub type Image = Result<(Vec<u8>, &'static str), ImageError>;
pub const INACCESSIBLE: &str = "Content is private, restricted or unavailable";

pub trait Provider: Send {
    fn require(&self) -> Res<()>;
    fn limit(&self) -> usize;
    fn writer(&self) -> Option<&str>;
    fn read(&mut self, request: Read<'_>) -> impl Future<Output = Res<Page>> + Send;
    fn image(&mut self, url: &str, budget: usize) -> impl Future<Output = Image> + Send;
    fn publish(&mut self, submission: Submission<'_>) -> impl Future<Output = Res<V>> + Send;
}

pub struct Service<P> {
    pub provider: P,
    pub mode: Mode,
    pub gate: write::Gate,
}
impl<P: Provider> Service<P> {
    pub async fn read(&mut self, request: Read<'_>) -> Res<V> {
        Ok(self.provider.read(request).await?.data)
    }
}

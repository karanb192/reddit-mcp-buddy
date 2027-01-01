use crate::*;
use api::Auth;
use reqwest::ResponseBuilderExt;
use std::{collections::VecDeque, time::Duration};
use tokio::time::advance;
type Reply = (u16, Vec<u8>, Vec<(&'static str, &'static str)>);
#[derive(Default)]
pub struct Mock {
    requests: Vec<reqwest::Request>,
    replies: VecDeque<Reply>,
}
impl Mock {
    fn json(&mut self, value: V) {
        self.replies
            .push_back((200, value.to_string().into_bytes(), vec![]))
    }
    fn code(&mut self, code: u16) {
        self.replies.push_back((code, vec![], vec![]))
    }
    pub fn respond(&mut self, r: reqwest::Request) -> Res<reqwest::Response> {
        let (code, body, headers) = self
            .replies
            .pop_front()
            .expect("unexpected outbound request");
        let mut b = axum::http::Response::builder()
            .url(r.url().clone())
            .status(code);
        self.requests.push(r);
        for (k, v) in headers {
            b = b.header(k, v)
        }
        Ok(b.body(body).unwrap().into())
    }
}
fn adapter() -> Api {
    Api::new(Auth{config:json!({"clientId":"example","clientSecret":"fake-secret","username":"tester","refreshToken":"fake-refresh"}),from_env:true},false).unwrap()
}
fn token(scope: &str) -> V {
    json!({"access_token":"fixture-bearer","token_type":"bearer","expires_in":3600,"scope":scope})
}
fn form(r: &reqwest::Request) -> V {
    let mut values = json!({});
    for (k, v) in url::form_urlencoded::parse(r.body().unwrap().as_bytes().unwrap()) {
        values[k.as_ref()] = json!(v)
    }
    values
}
fn service<P: Provider>(provider: P) -> Service<P> {
    Service::new(provider, Mode::Never, Default::default())
}
fn call(name: &str, a: V) -> V {
    json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":name,"arguments":a}})
}
async fn run<P: Provider>(svc: &mut Service<P>, name: &str, a: V) -> Res<V> {
    svc.call(name, &a, true, None::<&mut Answer>)
        .await
        .map(|x| x.0)
}

#[tokio::test]
async fn disposable_auth_file_and_env_precedence() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(".reddit-mcp-buddy");
    std::fs::create_dir(&path).unwrap();
    let path = path.join("auth.json");
    let data = json!({"clientId":"local","clientSecret":"local-secret","username":"tester","password":"fake-password"});
    std::fs::write(&path, data.to_string()).unwrap();
    let load = |v: V| Auth::load(|k| s(&v[k]).to_owned(), dir.path());
    let file = Api::new(
        load(json!({"REDDIT_CLIENT_ID":"$UNRESOLVED"})).unwrap(),
        false,
    )
    .unwrap();
    let mut svc = service(file);
    svc.enable(true, true).await;
    assert!(svc.writer().is_none());
    let mut file = svc.provider;
    file.mock.json(token("*"));
    file.mock.json(json!({"data":{}}));
    file.read(Read::User("tester")).await.unwrap();
    assert_eq!(form(&file.mock.requests[0])["grant_type"], "password");
    assert_eq!(std::fs::read_to_string(path).unwrap(), data.to_string());
    let auth = load(json!({"REDDIT_CLIENT_ID":"x","REDDIT_CLIENT_SECRET":"y"})).unwrap();
    assert!(auth.from_env && !auth.user());
    let mut svc = service(Api::new(auth, false).unwrap());
    svc.enable(true, true).await;
    assert!(svc.writer().is_none());
    let mut app = svc.provider;
    assert_eq!(app.limit, 60);
    app.mock.json(token("*"));
    app.mock.json(json!({}));
    app.read(Read::About("news")).await.unwrap();
    assert_eq!(
        form(&app.mock.requests[0])["grant_type"],
        "client_credentials"
    );
    assert!(load(json!({"REDDIT_REFRESH_TOKEN":"foo"})).is_err());
    assert!(load(json!({"REDDIT_REFRESH_TOKEN":"foo","REDDIT_PASSWORD":"foo"})).is_err());
}

#[tokio::test]
async fn no_credentials_fail_before_every_read() {
    let mut svc = service(Api::new(Auth::default(), false).unwrap());
    for (name, args) in [
        ("browse_subreddit", json!({"subreddit":"news"})),
        (
            "search_reddit",
            json!({"query":"qq","subreddits":["aa","bb"]}),
        ),
        ("find_subreddits", json!({"query":"x","candidates":["aa"]})),
        ("get_post_details", json!({"url":"redd.it/abcd"})),
        ("get_post_images", json!({"post_id":"abc"})),
        ("user_analysis", json!({"username":"test"})),
    ] {
        assert_eq!(
            run(&mut svc, name, args).await.unwrap_err(),
            contract::CONTRACT["access"]
        )
    }
    assert!(svc.image("https://i.redd.it/a", 1).await.is_err());
    assert!(svc.provider.mock.requests.is_empty());
    assert_eq!(
        run(&mut svc, "reddit_explain", json!({"term":"aMa"}))
            .await
            .unwrap(),
        contract::CONTRACT["terms"]["ama"]
    );
}

#[tokio::test(start_paused = true)]
async fn token_refresh_cache_and_window() {
    let mut api = adapter();
    api.mock.json(token("*"));
    api.mock.code(401);
    api.mock.json(token("*"));
    api.mock.code(503);
    api.mock
        .json(json!({"data":{"children":[{"data":{"id":"ok"}}]}}));
    let search = || Read::Search {
        sub: "a+b",
        query: "x&y",
        sort: "new",
        time: "week",
        limit: 12,
        adult: false,
    };
    let mut first = api.read(search()).await.unwrap();
    first.data[0]["id"] = json!("changed");
    assert_eq!(api.read(search()).await.unwrap().data[0]["id"], "ok");
    assert_eq!(api.mock.requests.len(), 5);
    let r = &api.mock.requests[1];
    assert_eq!(r.url().host_str(), Some("oauth.reddit.com"));
    assert_eq!(r.url().path(), "/r/a%2Bb/search.json");
    for (k, v) in [("raw_json", "1"), ("include_over_18", "off"), ("q", "x&y")] {
        assert!(r.url().query_pairs().any(|(x, y)| x == k && y == v))
    }
    assert_eq!(form(&api.mock.requests[0])["grant_type"], "refresh_token");
    for _ in 3..100 {
        api.charge().unwrap()
    }
    assert!(api.charge().is_err());
    api.read(search()).await.unwrap();
    advance(Duration::from_secs(601)).await;
    api.mock
        .replies
        .push_back((429, vec![], vec![("retry-after", "90")]));
    assert_eq!(
        api.read(search()).await.err().unwrap(),
        "Reddit HTTP 429. Retry in 90s."
    );
    api.no_cache = true;
    for _ in 0..2 {
        api.mock.json(json!({}));
        api.read(search()).await.unwrap();
    }
}

async fn enabled() -> Service<Api> {
    let mut api = service(adapter());
    api.provider.mock.json(token("identity read flair submit"));
    api.provider.mock.json(json!({"name":"Tester"}));
    api.enable(true, true).await;
    assert_eq!(api.writer(), Some("Tester"));
    api
}
#[tokio::test]
async fn startup_requires_stdio_opt_in_identity_and_scopes() {
    for (stdio, opt) in [(false, true), (true, false)] {
        let mut api = service(adapter());
        api.enable(stdio, opt).await;
        assert!(api.writer().is_none());
    }
    for (identity, scope) in [("tester", "read identity flair"), ("other", "*"), ("", "*")] {
        let mut api = service(adapter());
        api.provider.mock.json(token(scope));
        api.provider.mock.json(json!({"name":identity}));
        api.enable(true, true).await;
        assert!(api.writer().is_none());
    }
    let mut api = service(adapter());
    api.provider.mock.json(json!({"error":"fake-secret"}));
    api.enable(true, true).await;
    assert!(api.writer().is_none());
    let mut svc = enabled().await;
    let mut http = rpc::Session::default();
    let list = svc
        .rpc(
            &json!({"jsonrpc":"2.0","method":"tools/list","id":1}),
            &mut http,
        )
        .await
        .unwrap();
    assert_eq!(arr(&list["result"]["tools"]).len(), 7);
    for name in ["create_post", "add_comment", "subreddit_rules"] {
        let result = svc.rpc(&call(name, json!({})), &mut http).await.unwrap();
        assert!(s(&result["result"]["content"][0]["text"]).contains("Unknown tool"))
    }
}
#[tokio::test]
async fn posts_use_correct_forms_and_never_retry() {
    let mut api = enabled().await.provider;
    api.mock
        .json(json!({"json":{"errors":[],"data":{"id":"t3_abc","url":"https://redd.it/abc"}}}));
    assert_eq!(
        api.publish(Submission::Post(Post {
            title: "X",
            subreddit: "news",
            content: Content::Link("https://example.org"),
            nsfw: Some(true),
            send_replies: false,
            resubmit: false,
            flair_id: None,
            flair_text: None,
            spoiler: None
        }))
        .await
        .unwrap()["post_id"],
        "abc"
    );
    let r = &api.mock.requests[2];
    assert_eq!(r.url().path(), "/api/submit");
    assert_eq!(
        form(r),
        json!({"title":"X","sr":"news","kind":"link","url":"https://example.org","api_type":"json","sendreplies":"false","nsfw":"true","resubmit":"false"})
    );
    let comment = || Submission::Comment {
        target: "t1_aa",
        text: "reply",
    };
    api.mock.json(json!({"json":{"data":{"things":[{"data":{"id":"t1_bb","permalink":"/comments/abc/slug/bb"}}]}}}));
    assert_eq!(api.publish(comment()).await.unwrap()["comment_id"], "bb");
    assert_eq!(form(&api.mock.requests[3])["thing_id"], "t1_aa");
    api.mock
        .json(json!({"json":{"errors":[["RATELIMIT","wait 65 seconds fake-secret"]]}}));
    let msg = api.publish(comment()).await.unwrap_err();
    assert!(msg.contains("2 minute") && !msg.contains("fake-secret"));
    for code in [403, 404, 429, 500, 307, 401] {
        api.mock.code(code);
        assert!(api.publish(comment()).await.is_err());
    }
    assert_eq!(api.mock.requests.len(), 11);
    assert_eq!(api.auth.config["expiresAt"], 0)
}

#[tokio::test]
async fn image_redirects_are_counted_and_token_free() {
    let mut api = service(adapter());
    for url in [
        "http://i.redd.it/x",
        "https://i.redd.it.example.com/x",
        "https://user@i.redd.it/x",
        "https://i.redd.it:8080/x",
    ] {
        assert!(api.image(url, 20).await.is_err())
    }
    let url = "https://i.redd.it/p.png";
    api.provider
        .mock
        .replies
        .push_back((302, vec![], vec![("location", "https://example.com/")]));
    assert!(api.image(url, 20).await.is_err());
    api.provider.mock.replies.push_back((
        302,
        vec![],
        vec![("location", "https://preview.redd.it/x")],
    ));
    api.provider
        .mock
        .replies
        .push_back((200, b"GIF89a".to_vec(), vec![]));
    assert_eq!(api.image(url, 10).await.unwrap().1, "image/gif");
    for r in &api.provider.mock.requests {
        assert!(!r.headers().contains_key("authorization"))
    }
    api.provider
        .mock
        .replies
        .push_back((200, vec![0; 100], vec![]));
    assert!(matches!(
        api.image(url, 10).await,
        Err(ImageError::Large(_))
    ));
    api.provider.limit = 4;
    assert!(matches!(
        api.image(url, 10).await,
        Err(ImageError::Limited(_))
    ))
}

#[derive(Default)]
struct Fixture {
    thread: V,
    about: V,
    verification: Option<Res<V>>,
    publish_error: bool,
    read_only: bool,
    charges: usize,
    requirements: V,
    writes: Vec<V>,
    images: Vec<String>,
    reads: usize,
}
impl Provider for Fixture {
    fn require(&self) -> Res<()> {
        Ok(())
    }
    fn limit(&self) -> usize {
        100
    }
    fn env_user(&self) -> Option<&str> {
        (!self.read_only).then_some("tester")
    }
    async fn identity(&mut self) -> Res<String> {
        Ok("tester".into())
    }
    fn scopes(&self) -> &str {
        "read submit flair identity"
    }
    fn charge(&mut self) -> Res<()> {
        self.charges += 1;
        Ok(())
    }
    async fn read(&mut self, r: Read<'_>) -> Res<Page> {
        self.reads += 1;
        let posts = json!([{"id":"aa","over_18":false,"author":"ok","subreddit":"rust","score":2},{"title":"hidden","over_18":true},{"title":"unmarked"}]);
        let data = match r {
            Read::Thread { .. } => self.thread.clone(),
            Read::Info(_) => self
                .verification
                .clone()
                .unwrap_or_else(|| Ok(json!({"subreddit":"rust"})))?,
            Read::Share { .. } => json!("https://www.reddit.com/r/rust/comments/aa"),
            Read::Find { .. } => {
                json!([{"display_name":"large","subscribers":9000,"over18":false},{"display_name":"small","subscribers":2,"over18":false},{"display_name":"secret","subscribers":12}])
            }
            Read::Names(_) => {
                json!([{"display_name":"rust","subscribers":2,"over18":false},{"display_name":"locked","subreddit_type":"private"},{"display_name":"nsfw","over18":true}])
            }
            Read::About(_) => json!({"over18":true,"public_description":"hidden"}),
            Read::User(_) => json!({"name":"user","link_karma":2,"comment_karma":5}),
            Read::History { comments: true, .. } => {
                json!([{"id":"cc","body":"hidden"},{"id":"dd","body":"visible","over_18":false}])
            }
            Read::Browse { .. } | Read::Search { .. } | Read::History { .. } => posts,
            Read::Capabilities(_) => self.about.clone(),
            Read::Requirements(_) => self.requirements.clone(),
            Read::Flairs(_) => json!([{"id":"a"},{"id":"b","mod_only":true}]),
            Read::Rules(_) => json!([{"short_name":"Rule","description":"Example"}]),
        };
        Ok(Page::new(data))
    }
    async fn publish(&mut self, submission: Submission<'_>) -> Res<V> {
        if self.publish_error {
            return Err("rejected".into());
        }
        match submission {
            Submission::Post(a) => {
                self.writes
                    .push(json!([a.subreddit, a.title, a.send_replies]));
                Ok(json!({"post_id":"abc","url":"https://redd.it/abc"}))
            }
            Submission::Comment { target, text } => {
                self.writes.push(json!([target, text]));
                Ok(json!({"comment_id":"def","permalink":"/example"}))
            }
        }
    }
    async fn image_step(&mut self, url: &str, budget: usize) -> Result<ImageStep, ImageError> {
        if url.ends_with("unsafe") {
            return Ok(ImageStep::Redirect("https://example.com".into()));
        }
        if url.ends_with("invalid") {
            return Ok(ImageStep::Bytes(vec![0; 5]));
        }
        if url.ends_with("oversize") {
            return Ok(ImageStep::Bytes(vec![0; budget + 1]));
        }
        self.images.push(url.into());
        if url.ends_with("429") {
            return Err(ImageError::Limited("429".into()));
        }
        if url.ends_with("dead") {
            return Err(ImageError::Other("dead".into()));
        }
        let size = if url.ends_with("big") {
            images::MAX
        } else {
            10
        };
        if size > budget {
            return Err(ImageError::Large(Some(size as u64)));
        }
        Ok(ImageStep::Bytes(
            vec![255, 216, 255].into_iter().cycle().take(size).collect(),
        ))
    }
}
async fn fixture() -> Service<Fixture> {
    let mut svc = service(Fixture {
        about: json!({"over18":false,"submission_type":"any"}),
        requirements: json!({}),
        ..Default::default()
    });
    svc.enable(true, true).await;
    svc
}

#[tokio::test(start_paused = true)]
async fn substituted_provider_cannot_bypass_write_or_image_checks() {
    let mut svc = service(Fixture::default());
    for (stdio, requested) in [(false, true), (true, false)] {
        svc.enable(stdio, requested).await;
        assert!(
            run(
                &mut svc,
                "create_post",
                json!({"title":"Example","subreddit":"news"})
            )
            .await
            .is_err()
        );
    }
    assert!(svc.provider.writes.is_empty());
    assert_eq!(svc.provider.reads, 0);
    for path in ["unsafe", "invalid", "oversize"] {
        assert!(
            svc.image(&format!("https://i.redd.it/{path}"), 10)
                .await
                .is_err()
        );
    }
    assert_eq!(svc.provider.charges, 3);
    let mut svc = fixture().await;
    let a = json!({"subreddit":"rust","title":"Example"});
    assert_eq!(
        run(&mut svc, "create_post", a.clone()).await.unwrap()["status"],
        "confirmation_required"
    );
    run(&mut svc, "create_post", a).await.unwrap();
    assert_eq!(svc.provider.writes, vec![json!(["rust", "Example", true])]);
}

#[tokio::test]
async fn substitute_provider_through_mcp_and_keep_owner_lock() {
    let mut svc = fixture().await;
    for (name, args) in [
        (
            "browse_subreddit",
            json!({"subreddit":"/r/news","include_nsfw":true,"include_subreddit_info":true}),
        ),
        (
            "search_reddit",
            json!({"query":"test","include_nsfw":true,"author":"u/ok"}),
        ),
        ("user_analysis", json!({"username":"u/test"})),
        (
            "find_subreddits",
            json!({"query":"example","candidates":["rust","nsfw","locked","nope","r/Rust"]}),
        ),
    ] {
        let reply = svc
            .rpc(&call(name, args), &mut rpc::Session::default())
            .await
            .unwrap();
        let data: V = serde_json::from_str(s(&reply["result"]["content"][0]["text"])).unwrap();
        assert!(!data.to_string().contains("\"hidden\""));
        match name {
            "browse_subreddit" => {
                assert_eq!(data["data_source"], "api");
                assert_eq!(data["total_posts"], 1);
                assert!(data.get("subreddit_info").is_none())
            }
            "search_reddit" => {
                assert_eq!(data["nsfw_hidden"], 2);
                assert_eq!(data["total_results"], 1)
            }
            "user_analysis" => {
                assert_eq!(data["karma"]["total"], 7);
                assert_eq!(data["nsfwHidden"], 3);
                assert_eq!(data["recentComments"][0]["body"], "visible")
            }
            _ => {
                assert_eq!(data["results"][0]["name"], "rust");
                assert_eq!(data["total_results"], 2);
                assert_eq!(data["small_hidden"], 1);
                assert_eq!(data["nsfw_hidden"], 2);
                assert_eq!(data["not_found"], json!(["nope"]));
                assert_eq!(data["unavailable"][0]["reason"], "private")
            }
        }
    }
    assert!(svc.provider.reads >= 8);
    assert_eq!(Mode::parse("typo"), Mode::Never);
    svc.mode = Mode::Always;
    assert_eq!(
        run(&mut svc, "search_reddit", json!({"query":"x"}))
            .await
            .unwrap()["total_results"],
        3
    );
    assert_eq!(
        run(
            &mut svc,
            "search_reddit",
            json!({"query":"x","include_nsfw":false})
        )
        .await
        .unwrap()["total_results"],
        2
    );
}
#[tokio::test]
async fn thread_urls_tree_and_full_text_links() {
    let mut svc = fixture().await;
    let post = json!({"id":"abc","selftext":"🙂".repeat(110),"over_18":false});
    svc.provider.thread = json!({"post":post,"comments":[{"body":format!("{} [docs](https://example.com/test).","x".repeat(120)),"replies":[{"body":"https://example.com/a,"}]},{"body":"https://example.com/a"}]});
    for url in [
        "redd.it/abc",
        "reddit.com/gallery/abc",
        "old.reddit.com/user/test-user/comments/abc/slug",
        "reddit.com/r/rust/s/code",
        "https://reddit.com/r/rust/comments/abc",
    ] {
        let data=run(&mut svc,"get_post_details",json!({"url":url,"max_top_comments":1,"max_content_chars":100,"max_comment_chars":100,"extract_links":true})).await.unwrap();
        assert_eq!(data["post"]["content_length"], 110);
        assert_eq!(data["total_comments"], 3);
        assert_eq!(arr(&data["top_comments"]).len(), 1);
        assert_eq!(data["top_comments"][0]["body_truncated"], true);
        assert_eq!(
            data["extracted_links"],
            json!(["https://example.com/test", "https://example.com/a"])
        );
    }
    for url in [
        "evil.example/r/news/comments/ab",
        "reddit.com/search?q=/r/news/comments/ab",
        "reddit.com/r/news/comments/ab_cd",
        "ftp://reddit.com/comments/abc",
    ] {
        assert!(
            run(&mut svc, "get_post_details", json!({"url":url}))
                .await
                .is_err()
        )
    }
    for name in ["get_post_details", "get_post_images"] {
        for value in [V::Null, json!(true), json!(0)] {
            svc.provider.thread["post"]["over_18"] = value;
            assert!(
                run(&mut svc, name, json!({"post_id":"t3_abc"}))
                    .await
                    .unwrap_err()
                    .contains(contract::NEVER)
            )
        }
    }
}
#[test]
fn link_cuts_and_input_limits() {
    let cases: Vec<(String, Vec<String>)> =
        serde_json::from_str(include_str!("../links.json")).unwrap();
    for (input, expected) in cases {
        assert_eq!(links::extract(&input), expected, "{input}");
    }
    for (input, expect) in [
        (
            "[https://a.com](https://b.com)",
            vec!["https://a.com", "https://b.com"],
        ),
        (
            "<https://a.com>,<https://b.com>",
            vec!["https://a.com", "https://b.com"],
        ),
        ("`https://a.com`.", vec!["https://a.com"]),
        ("https://a.com/x(y).", vec!["https://a.com/x(y)"]),
        (
            "https://a.com/?q=[ok](open)",
            vec!["https://a.com/?q=[ok](open)"],
        ),
        ("https://!", vec!["https://!"]),
    ] {
        assert_eq!(links::extract(input), expect)
    }
    assert!(contract::too_large(&json!({"items":vec![0;1000]})));
    assert!(!contract::too_large(&json!({"items":vec![0;999]})));
    for args in [
        json!({"subreddit":"../test"}),
        json!({"subreddit":"news","limit":101}),
        json!({"subreddit":"news","sort":"bogus"}),
        json!({"subreddit":"news","include_nsfw":1}),
    ] {
        assert!(contract::parse("browse_subreddit", &args, false).is_err())
    }
}

#[tokio::test]
async fn crossposts_links_and_image_limits() {
    let mut svc = fixture().await;
    let name = "get_post_images";
    let args = json!({"post_id":"abc","subreddit":"rust","include_comments":true});
    let mut post = json!({"id":"abc","over_18":false,"selftext":"https://i.redd.it/a","crosspost_parent":"t3_def","url":"https://i.redd.it/post.jpg"});
    for shared in [
        json!([]),
        json!([{"over_18":true}]),
        json!([{"over_18":false,"crosspost_parent":"t3_ghi"}]),
    ] {
        post["crosspost_parent_list"] = shared;
        svc.provider.thread =
            json!({"post":post,"comments":[{"id":"c1","body":"https://i.redd.it/b"}]});
        let data = run(&mut svc, name, args.clone()).await.unwrap();
        assert_eq!(data["images_returned"], 0);
        assert!(svc.provider.images.is_empty());
    }
    svc.provider.thread = json!({"post":{"over_18":false,"gallery_data":{"items":[{"media_id":"b"},{"media_id":"a"}]},"media_metadata":{"a":{"e":"Image","s":{"u":"https://i.redd.it/big","x":1200},"p":[{"u":"https://preview.redd.it/small","x":800}]},"b":{"e":"Image","s":{"u":"https://i.redd.it/b","x":1600}}}}});
    let (summary, blocks) = svc
        .call(name, &args, false, None::<&mut rpc::Session>)
        .await
        .unwrap();
    assert_eq!(blocks.len(), 2);
    assert_eq!(summary["images"][1]["width"], 800);
    assert_eq!(
        svc.provider.images,
        [
            "https://i.redd.it/b",
            "https://i.redd.it/big",
            "https://preview.redd.it/small"
        ]
    );
    svc.mode = Mode::Ask;
    for (suffix, count) in [("dead", 12), ("429", 1), ("big", 1)] {
        svc.provider.images.clear();
        let links = (0..100)
            .map(|i| format!("https://i.redd.it/{i}/{suffix}"))
            .collect::<Vec<_>>()
            .join(" ");
        svc.provider.thread = json!({"post":{"over_18":false,"selftext":links}});
        let message = svc
            .rpc(&call(name, args.clone()), &mut rpc::Session::default())
            .await
            .unwrap();
        assert_eq!(svc.provider.images.len(), count);
        assert!(message.to_string().len() < 4 * 1024 * 1024)
    }
}
struct Answer(bool);
impl write::Confirm for Answer {
    async fn ask(&mut self, message: String) -> Res<bool> {
        assert!(message.to_lowercase().contains("u/tester"));
        if message.contains("broken channel") {
            return Err("disconnected".into());
        }
        Ok(self.0)
    }
}

#[tokio::test(start_paused = true)]
async fn exact_preview_replay_crosspost_and_interval() {
    let mut svc = fixture().await;
    let name = "create_post";
    let mut a =
        json!({"title":"A title","body_markdown":"a  b","subreddit":"rust","validate_only":true});
    assert_eq!(run(&mut svc, name, a.clone()).await.unwrap()["valid"], true);
    a["validate_only"] = json!(false);
    a["spoiler"] = json!(true);
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["status"],
        "confirmation_required"
    );
    a["body_markdown"] = json!("a b");
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["status"],
        "confirmation_required"
    );
    assert!(svc.provider.writes.is_empty());
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["status"],
        "live"
    );
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["status"],
        "unverified"
    );
    a["subreddit"] = json!("other");
    assert!(
        run(&mut svc, name, a.clone())
            .await
            .unwrap_err()
            .contains("interval")
    );
    advance(Duration::from_secs(15)).await;
    assert!(
        svc.call(name, &a, true, Some(&mut Answer(false)))
            .await
            .is_err()
    );
    let data = svc
        .call(name, &a, true, Some(&mut Answer(true)))
        .await
        .unwrap()
        .0;
    assert!(s(&data["warnings"][0]).contains("r/rust"));
    assert_eq!(svc.provider.writes.len(), 2);
}
#[tokio::test(start_paused = true)]
async fn comment_targets_expiry_and_hourly_floor() {
    let mut svc = fixture().await;
    svc.gate = write::Gate::configured(|_| "999".into());
    let name = "add_comment";
    for bad in [
        json!({"text":"x"}),
        json!({"text":"x","post_id":"aa","comment_id":"bb"}),
        json!({"text":"x","url":"redd.it/abc"}),
        json!({"text":"x","url":"https://evil.example/comments/abc"}),
    ] {
        assert!(run(&mut svc, name, bad).await.is_err())
    }
    let a = json!({"url":"https://reddit.com/r/rust/comments/abc/slug/def","text":"hello"});
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["would_comment"]["target"],
        "t1_def"
    );
    advance(Duration::from_secs(900)).await;
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["status"],
        "confirmation_required"
    );
    assert_eq!(
        run(&mut svc, name, a.clone()).await.unwrap()["comment_id"],
        "def"
    );
    assert!(
        run(&mut svc, name, a)
            .await
            .unwrap()
            .get("warnings")
            .is_some()
    );
    assert_eq!(svc.provider.writes.len(), 1);
    svc.gate = write::Gate::configured(|k| {
        if k.contains("INTERVAL") {
            "1".into()
        } else {
            "999".into()
        }
    });
    for i in 0..30 {
        let a = json!({"post_id":"aa","text":i.to_string()});
        svc.call(name, &a, true, Some(&mut Answer(true)))
            .await
            .unwrap();
        assert!(
            run(&mut svc, name, json!({"post_id":"bb","text":"x"}))
                .await
                .unwrap_err()
                .contains("15s")
        );
        advance(Duration::from_secs(15)).await;
    }
    let args = json!({"post_id":"aa","text":"next"});
    assert!(
        run(&mut svc, name, args.clone())
            .await
            .unwrap_err()
            .contains("30 comments")
    );
    advance(Duration::from_secs(3600)).await;
    assert_eq!(
        run(&mut svc, name, args).await.unwrap()["status"],
        "confirmation_required"
    )
}
#[tokio::test(start_paused = true)]
async fn rules_flairs_preflight_and_caps() {
    let mut svc = fixture().await;
    let data = run(&mut svc, "subreddit_rules", json!({"subreddit":"rust"}))
        .await
        .unwrap();
    assert_eq!(arr(&data["flairs"]).len(), 1);
    assert_eq!(data["rules"][0]["short_name"], "Rule");
    let name = "create_post";
    let mut a = json!({"subreddit":"rust","title":"Title","validate_only":true});
    for req in [
        json!({"is_flair_required":true}),
        json!({"title_text_min_length":10}),
        json!({"title_text_max_length":2}),
        json!({"title_required_strings":["other"]}),
        json!({"title_blacklisted_strings":["title"]}),
        json!({"title_regexes":["^other"]}),
        json!({"body_restriction_policy":"required"}),
    ] {
        svc.provider.requirements = req;
        assert!(run(&mut svc, name, a.clone()).await.is_err())
    }
    a["link_url"] = json!("https://a.example.org/test");
    for req in [
        json!({"domain_blacklist":["example.org"]}),
        json!({"domain_whitelist":["example.net"]}),
    ] {
        svc.provider.requirements = req;
        assert!(run(&mut svc, name, a.clone()).await.is_err())
    }
    svc.provider.requirements = json!({"domain_whitelist":["example.org"]});
    svc.provider.about["submission_type"] = json!("self");
    assert!(run(&mut svc, name, a.clone()).await.is_err());
    svc.provider.about["submission_type"] = json!("link");
    svc.gate = write::Gate::configured(|_| "1".into());
    run(&mut svc, name, a.clone()).await.unwrap();
    a["validate_only"] = json!(false);
    run(&mut svc, name, a.clone()).await.unwrap();
    advance(Duration::from_secs(15)).await;
    a["title"] = json!("Another");
    assert!(run(&mut svc, name, a).await.unwrap_err().contains("cap"));
    assert_eq!(svc.provider.writes.len(), 1)
}
#[tokio::test(start_paused = true)]
async fn partial_rules_and_unavailable_capabilities() {
    let mut svc = enabled().await;
    svc.provider.no_cache = true;
    let args = json!({"subreddit":"rust"});
    let name = "subreddit_rules";
    svc.provider.mock.code(403);
    assert_eq!(
        run(&mut svc, name, args.clone()).await.unwrap_err(),
        INACCESSIBLE
    );
    svc.provider.mock.code(500);
    assert_eq!(
        run(&mut svc, name, args.clone()).await.unwrap_err(),
        contract::NEVER
    );
    svc.provider.mock.json(json!({"data":{"over18":true}}));
    assert_eq!(
        run(&mut svc, name, args.clone()).await.unwrap_err(),
        contract::NEVER
    );
    svc.mode = Mode::Ask;
    for _ in 0..4 {
        svc.provider.mock.code(500)
    }
    let partial = run(&mut svc, name, args.clone()).await.unwrap();
    for k in [
        "capabilities_note",
        "rules_note",
        "flairs_note",
        "requirements_note",
    ] {
        assert!(partial[k].is_string())
    }
    for count in [0, 21] {
        svc.provider
            .mock
            .json(json!({"data":{"over18":false,"submit_text":"x".repeat(550)}}));
        svc.provider.mock.json(json!({"rules":[]}));
        svc.provider.mock.json(json!({"blank":" ","body_restriction_policy":"none","other":null,"items":[],"useful":true}));
        svc.provider
            .mock
            .json(json!(vec![json!({"id":"one"}); count]));
        let data = run(&mut svc, name, args.clone()).await.unwrap();
        assert_eq!(data["posting_requirements"], json!({"useful":true}));
        assert!(s(&data["capabilities"]["submit_text"]).ends_with('…'));
        assert!(data["flairs_note"].is_string() && data["rules_note"].is_string());
        assert_eq!(arr(&data["flairs"]).len(), count.min(20));
    }
    let input = json!({"subreddit":"rust","title":"Example","validate_only":true});
    svc.provider.mock.code(500);
    svc.provider.mock.code(404);
    assert_eq!(
        arr(&run(&mut svc, "create_post", input).await.unwrap()["not_checked"]).len(),
        5
    );
}

#[tokio::test(start_paused = true)]
async fn unsupported_content_and_moderation_patterns() {
    let mut svc = fixture().await;
    let name = "create_post";
    let input =
        json!({"subreddit":"rust","title":"Test","validate_only":true,"body_markdown":"body"});
    for (field, value) in [
        ("media", json!([])),
        ("poster_path", json!("video")),
        ("link_url", json!("https://example.org")),
    ] {
        let mut a = input.clone();
        a[field] = value;
        assert!(run(&mut svc, name, a).await.is_err())
    }
    svc.provider.requirements = json!({"body_restriction_policy":"notAllowed"});
    assert!(run(&mut svc, name, input.clone()).await.is_err());
    svc.provider.about["restrict_posting"] = json!(true);
    let mut patterns = vec![String::from("^test"); 11];
    patterns[0] = "a".repeat(1001);
    patterns[1] = "(".into();
    svc.provider.requirements = json!({"title_regexes":patterns});
    let validation = run(&mut svc, name, input).await.unwrap();
    assert_eq!(arr(&validation["warnings"]).len(), 4);
    assert!(svc.provider.writes.is_empty());
}

#[tokio::test(start_paused = true)]
async fn post_verification_does_not_resubmit() {
    for status in ["filtered", "unverified"] {
        let mut svc = enabled().await;
        let a = json!({"subreddit":"rust","title":"Test","body_markdown":"demo"});
        svc.provider.mock.json(json!({"data":{"over18":false}}));
        svc.provider.mock.json(json!({}));
        svc.provider
            .mock
            .json(json!({"json":{"data":{"id":"abc","url":"https://redd.it/abc"},"errors":[]}}));
        if status == "filtered" {
            svc.provider.mock.json(json!({"data":{"children":[]}}))
        } else {
            svc.provider.mock.code(500)
        }
        let (result, _) = svc
            .call("create_post", &a, true, Some(&mut Answer(true)))
            .await
            .unwrap();
        assert_eq!(result["status"], status);
        assert_eq!(result["post_id"], "abc");
        assert_eq!(form(&svc.provider.mock.requests[4])["text"], "demo");
        assert_eq!(svc.provider.mock.requests[5].url().path(), "/api/info.json");
    }
}
#[tokio::test(start_paused = true)]
async fn incomplete_provider_responses() {
    let mut svc = fixture().await;
    let a = json!({"subreddit":"rust","title":"Example","validate_only":true});
    svc.mode = Mode::Ask;
    svc.provider.about = V::Null;
    svc.provider.requirements = V::Null;
    let result = run(&mut svc, "create_post", a.clone()).await.unwrap();
    assert_eq!(arr(&result["not_checked"]).len(), 5);
    for (response, status) in [
        (Ok(json!({"removed_by_category":"moderator"})), "filtered"),
        (Err("timeout".into()), "unverified"),
    ] {
        let mut svc = fixture().await;
        svc.provider.verification = Some(response);
        let input = json!({"subreddit":"rust","title":"Example"});
        let result = svc
            .call("create_post", &input, true, Some(&mut Answer(true)))
            .await
            .unwrap()
            .0;
        assert_eq!(result["status"], status);
        assert_eq!(svc.provider.writes.len(), 1)
    }
}
#[tokio::test(start_paused = true)]
async fn provider_and_confirmation_errors_do_not_commit() {
    let mut svc = fixture().await;
    let mut a = json!({"subreddit":"rust","title":"Title"});
    svc.provider.read_only = true;
    svc.enable(true, true).await;
    assert!(svc.write(true, &a, Some(&mut Answer(true))).await.is_err());
    svc.provider.read_only = false;
    svc.enable(true, true).await;
    svc.provider.about = json!({"over18":true});
    assert!(svc.write(true, &a, Some(&mut Answer(true))).await.is_err());
    svc.provider.about = json!({"over18":false});
    for url in ["invalid", "mailto:address@example.org"] {
        a["link_url"] = json!(url);
        assert!(svc.write(true, &a, Some(&mut Answer(true))).await.is_err());
    }
    let comment = json!({"post_id":"aa","text":"broken channel"});
    assert!(
        svc.write(false, &comment, Some(&mut Answer(true)))
            .await
            .is_err()
    );
    let a = json!({"post_id":"aa","text":"example"});
    svc.provider.publish_error = true;
    assert!(svc.write(false, &a, Some(&mut Answer(true))).await.is_err());
    assert!(svc.provider.writes.is_empty());
    svc.provider.publish_error = false;
    svc.write(false, &a, Some(&mut Answer(true))).await.unwrap();
    assert_eq!(svc.provider.writes.len(), 1);
}

#[tokio::test]
async fn adapter_rules_and_flair_selector() {
    let mut svc = enabled().await;
    svc.provider.mock.json(json!({"data":{"over18":false}}));
    svc.provider
        .mock
        .json(json!({"rules":[{"short_name":"be civil","kind":"all","description":"Be kind"}]}));
    svc.provider
        .mock
        .json(json!({"title_text_min_length":2,"body_restriction_policy":"required"}));
    svc.provider.mock.code(403);
    svc.provider
        .mock
        .json(json!({"choices":[{"flair_template_id":"selected","flair_text":"Example"}]}));
    let data = run(&mut svc, "subreddit_rules", json!({"subreddit":"rust"}))
        .await
        .unwrap();
    assert_eq!(data["flairs"][0]["id"], "selected");
    assert_eq!(data["rules"][0]["description"], "Be kind");
    assert_eq!(
        data["posting_requirements"]["body_restriction_policy"],
        "required"
    );
}
#[tokio::test]
async fn stdio_uses_negotiated_form_and_requires_an_explicit_yes() {
    use tokio::io::AsyncReadExt;
    for capability in [json!({}), json!({"form":{}})] {
        let mut svc = fixture().await;
        let mut input = String::new();
        let mut send = |v: V| {
            input.push_str(&format!("{v}\n"));
        };
        let comment = call("add_comment", json!({"post_id":"abc","text":"reply"}));
        send(comment.clone());
        send(comment.clone());
        send(
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"elicitation":capability},"clientInfo":{"name":"fixture","version":"1"}}}),
        );
        send(json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
        for (i, response) in [
            json!({"action":"decline"}),
            json!({"action":"cancel"}),
            json!({"action":"accept","content":{"confirm":false}}),
            json!({"action":"accept"}),
            json!({"action":"accept","content":{"confirm":true}}),
        ]
        .into_iter()
        .enumerate()
        {
            send(comment.clone());
            send(json!({"jsonrpc":"2.0","id":format!("confirm-{}",i+1),"result":response}));
        }
        let (mut client, out) = tokio::io::duplex(128 * 1024);
        rpc::serve_stream(&mut svc, std::io::Cursor::new(input.into_bytes()), out)
            .await
            .unwrap();
        let mut text = String::new();
        client.read_to_string(&mut text).await.unwrap();
        let replies: Vec<V> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(replies[0]["result"]["isError"], true);
        assert_eq!(replies[1]["result"]["isError"], true);
        assert_eq!(replies[3]["result"]["tools"], contract::CONTRACT["tools"]);
        for i in 0..5 {
            assert_eq!(replies[4 + 2 * i]["method"], "elicitation/create");
            assert_eq!(replies[5 + 2 * i]["result"]["isError"] == true, i < 4)
        }
        assert_eq!(svc.provider.writes, vec![json!(["t3_abc", "reply"])]);
    }
}
#[tokio::test]
async fn reddit_adapter_normalizes_threads_and_share_links() {
    let mut svc = service(adapter());
    svc.provider.mock.replies.push_back((
        302,
        vec![],
        vec![(
            "location",
            "https://old.reddit.com/user/example-user/comments/abc/title",
        )],
    ));
    svc.provider.mock.json(token("read"));
    let child = json!({"kind":"t1","data":{"id":"c2","body":"note","replies":""}});
    let replies =
        json!({"data":{"children":[child,{"kind":"more","data":{}},{"kind":"t1","data":null}]}});
    let post = json!({"kind":"t3","data":{"id":"abc","over_18":false}});
    let comment = json!({"kind":"t1","data":{"id":"c1","body":"test","replies":replies}});
    svc.provider
        .mock
        .json(json!([{"data":{"children":[post]}},{"data":{"children":[comment]}}]));
    let detail = run(
        &mut svc,
        "get_post_details",
        json!({"url":"https://reddit.com/r/news/s/Abc"}),
    )
    .await
    .unwrap();
    assert_eq!(detail["total_comments"], 2);
    assert_eq!(detail["top_comments"][0]["replies"][0]["id"], "c2");
    let requests = &svc.provider.mock.requests;
    assert!(!requests[0].headers().contains_key("authorization"));
    assert_eq!(
        requests[2].url().path(),
        "/r/u_example-user/comments/abc.json"
    );
    assert_eq!(
        requests[2].headers()["authorization"],
        "Bearer fixture-bearer"
    );
    svc.provider.mock.replies.push_back((
        302,
        vec![],
        vec![("location", "https://foreign.example/r/news/comments/abc")],
    ));
    assert!(
        run(
            &mut svc,
            "get_post_details",
            json!({"url":"reddit.com/r/news/s/Bad"})
        )
        .await
        .is_err()
    );
}
#[tokio::test]
async fn unexpected_provider_envelopes_do_not_crash_the_server() {
    let mut api = adapter();
    api.mock.json(token("read"));
    for request in [
        Read::User("example"),
        Read::About("rust"),
        Read::Rules("rust"),
    ] {
        api.mock.json(json!("unexpected"));
        assert!(api.read(request).await.unwrap().data.is_null())
    }
}

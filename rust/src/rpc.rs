use crate::*;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
    response::{IntoResponse, Response},
};
use contract::CONTRACT;
use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines},
    sync::Mutex,
    time::timeout,
};
const VERSIONS: [&str; 5] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
const MAX: usize = 10 * 1024 * 1024;
pub fn version() -> &'static str {
    static PACKAGE: LazyLock<V> =
        LazyLock::new(|| serde_json::from_str(include_str!("../../package.json")).unwrap());
    s(&PACKAGE["version"])
}
fn error(id: &V, code: i32, msg: &str) -> V {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})
}
fn ok(id: &V, result: V) -> V {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}

struct Channel {
    lines: Lines<BufReader<Box<dyn AsyncRead + Unpin + Send>>>,
    out: Box<dyn AsyncWrite + Unpin + Send>,
}
#[derive(Default)]
pub struct Session {
    channel: Option<Channel>,
    form: Option<bool>,
    active: V,
    seq: u64,
}
async fn emit(out: &mut (impl AsyncWrite + Unpin), value: &V) -> Res<()> {
    out.write_all(format!("{value}\n").as_bytes())
        .await
        .map_err(|_| "stdio output failed")?;
    out.flush()
        .await
        .map_err(|_| "stdio flush failed".to_owned())
}
impl write::Confirm for Session {
    async fn ask(&mut self, message: String) -> Res<bool> {
        let Some(Channel { lines, out }) = &mut self.channel else {
            return Err("No stdio confirmation channel".into());
        };
        self.seq += 1;
        let id = json!(format!("confirm-{}", self.seq));
        let schema = json!({"type":"object","properties":{"confirm":{"type":"boolean","title":"Submit to Reddit?","description":"true submits the full content, which may be longer than the preview, with the displayed options; false aborts."}},"required":["confirm"]});
        emit(out,&json!({"jsonrpc":"2.0","method":"elicitation/create","id":id,"params":{"message":message,"requestedSchema":schema}})).await?;
        timeout(Duration::from_secs(300), async {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(r) = serde_json::from_str::<V>(&line) else {
                    continue;
                };
                if r["jsonrpc"] != "2.0" {
                    continue;
                }
                if r["method"] == "notifications/cancelled"
                    && r["params"]["requestId"] == self.active
                {
                    return Ok(false);
                }
                if r.get("method").is_none() && r["id"] == id {
                    return Ok(r.get("error").is_none()
                        && r["result"]["action"] == "accept"
                        && r["result"]["content"]["confirm"] == true);
                }
                if r.get("id").is_some() && r.get("method").is_some() {
                    emit(
                        out,
                        &if r["method"] == "ping" {
                            ok(&r["id"], json!({}))
                        } else {
                            error(&r["id"], -32000, "Awaiting confirmation")
                        },
                    )
                    .await?
                }
            }
            Ok(false)
        })
        .await
        .map_err(|_| "Confirmation timed out")?
    }
}

impl<P: Provider> Service<P> {
    fn initialize(&self, params: &V, writer: Option<&str>) -> V {
        let version = s(&params["protocolVersion"]);
        let mode = match self.mode {
            Mode::Ask => "ask",
            Mode::Never => "never",
            Mode::Always => "always",
        };
        let limit = self.provider.limit();
        let mut instructions = s(&CONTRACT["instructions"][mode])
            .replace("60 requests/minute", &format!("{limit} requests/minute"));
        if self.provider.require().is_err() {
            instructions = instructions.replace("TTL: 5 minutes", "TTL: 15 minutes")
        }
        if let Some(user) = writer {
            instructions.push_str("\n\n");
            instructions.push_str(&s(&CONTRACT["posting"]).replace("example_user", user))
        }
        json!({"protocolVersion":if VERSIONS.contains(&version){version}else{VERSIONS[0]},"capabilities":{"tools":{}},"serverInfo":{"name":"reddit-mcp-buddy","version":self::version()},"instructions":instructions})
    }

    pub async fn call(
        &mut self,
        name: &str,
        input: &V,
        write: bool,
        confirm: Option<&mut impl write::Confirm>,
    ) -> Res<(V, Vec<V>)> {
        let a = contract::parse(name, input, write && self.writer().is_some())?;
        if name == "reddit_explain" {
            let terms = &CONTRACT["terms"];
            let term = s(&a["term"]).to_lowercase();
            return Ok((terms.get(term).unwrap_or(&terms["unknown"]).clone(), vec![]));
        }
        self.provider.require()?;
        let result = match name {
            "browse_subreddit" | "search_reddit" => {
                self.listing(&a, name == "browse_subreddit").await?
            }
            "user_analysis" => self.user(&a).await?,
            "find_subreddits" => self.find(&a).await?,
            "get_post_images" | "get_post_details" => {
                let images = name == "get_post_images";
                let thread = self.thread(&a, images).await?;
                if images {
                    return self.images(&thread, &a).await;
                }
                posts::details(&thread, &a)
            }
            "subreddit_rules" => self.rules(&a).await?,
            "create_post" | "add_comment" => self.write(name == "create_post", &a, confirm).await?,
            _ => return Err(format!("Unknown tool: {name}")),
        };
        Ok((result, vec![]))
    }
    pub async fn rpc(&mut self, r: &V, session: &mut Session) -> Option<V> {
        let id = &r["id"];
        let params = &r["params"];
        if r["jsonrpc"] != "2.0"
            || !r["method"].is_string()
            || r.get("id").is_some() && !id.is_number() && !id.is_string()
        {
            return Some(error(&V::Null, -32600, "Invalid Request"));
        }
        r.get("id")?;
        let writer = if session.channel.is_some() {
            self.writer()
        } else {
            None
        };
        let write = writer.is_some() && session.form.is_some();
        let result = match s(&r["method"]) {
            "initialize" => {
                if session.form.is_some() {
                    return Some(error(id, -32600, "Already initialized"));
                }
                let elicitation = params["capabilities"].get("elicitation");
                if elicitation.is_some_and(|v| !v.is_object())
                    || !params["capabilities"].is_object()
                    || !params["protocolVersion"].is_string()
                    || params["capabilities"]["elicitation"]
                        .get("form")
                        .is_some_and(|form| !form.is_object())
                {
                    return Some(error(
                        id,
                        -32602,
                        "Invalid client capabilities or protocol version",
                    ));
                }
                // Older clients advertise form support with an empty object.
                session.form =
                    Some(elicitation.is_some_and(|v| v == &json!({}) || v["form"].is_object()));
                self.initialize(params, writer)
            }
            "ping" => json!({}),
            "tools/list" => json!({"tools":contract::tools(write)}),
            "tools/call" => {
                let Some(name) = params["name"].as_str() else {
                    return Some(error(id, -32602, "Missing tool name"));
                };
                let input = &params["arguments"];
                if contract::too_large(input) {
                    return Some(error(
                        id,
                        -32602,
                        &format!(
                            "Invalid arguments for tool {name}: more than 1000 array elements and object keys"
                        ),
                    ));
                }
                session.active = id.clone();
                let confirm = (session.form == Some(true)).then_some(session);
                match self.call(name, input, write, confirm).await {
                    Ok((data, mut blocks)) => {
                        blocks.insert(0,json!({"type":"text","text":serde_json::to_string_pretty(&data).unwrap()}));
                        json!({"content":blocks})
                    }
                    Err(msg) => {
                        json!({"content":[{"type":"text","text":format!("Error: {msg}")}],"isError":true})
                    }
                }
            }
            _ => return Some(error(id, -32601, "Method not found")),
        };
        Some(ok(id, result))
    }
}

pub async fn stdio<P: Provider>(mut service: Service<P>) -> Res<()> {
    serve_stream(&mut service, tokio::io::stdin(), tokio::io::stdout()).await
}
pub async fn serve_stream<P: Provider>(
    service: &mut Service<P>,
    input: impl AsyncRead + Unpin + Send + 'static,
    output: impl AsyncWrite + Unpin + Send + 'static,
) -> Res<()> {
    let mut session = Session {
        channel: Some(Channel {
            lines: BufReader::new(Box::new(input) as Box<dyn AsyncRead + Unpin + Send>).lines(),
            out: Box::new(output),
        }),
        ..Default::default()
    };
    while let Some(line) = session
        .channel
        .as_mut()
        .unwrap()
        .lines
        .next_line()
        .await
        .map_err(|_| "stdio input failed")?
    {
        let reply = match serde_json::from_str::<V>(&line) {
            Ok(r) if line.len() <= MAX => service.rpc(&r, &mut session).await,
            _ => Some(error(&V::Null, -32700, "Parse error")),
        };
        if let Some(reply) = reply {
            emit(&mut session.channel.as_mut().unwrap().out, &reply).await?
        }
    }
    Ok(())
}

pub struct Http<P> {
    pub shared: Mutex<Service<P>>,
    pub hosts: Vec<String>,
    pub origins: Vec<String>,
}
impl<P: Provider> Http<P> {
    async fn handle(&self, req: Request<Body>) -> Response {
        let headers = req.headers();
        let origin = headers.get(header::ORIGIN);
        if headers.get_all(header::HOST).iter().count() > 1
            || !self.hosts.is_empty()
                && !self
                    .hosts
                    .iter()
                    .any(|v| headers.get(header::HOST).is_some_and(|h| h == v.as_str()))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        if headers.get_all(header::ORIGIN).iter().count() > 1
            || origin.is_some_and(|o| !self.origins.iter().any(|x| x != "*" && o == x.as_str()))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let origin = origin.cloned();
        let mut response = match (req.method(), req.uri().path()) {
            (&Method::OPTIONS, _) => StatusCode::OK.into_response(),
            (&Method::GET, "/") => "Reddit MCP Buddy Server (Streamable HTTP)\n".into_response(),
            (&Method::GET, "/health") => axum::Json(json!({
                "status": "ok", "server": "reddit-mcp-buddy", "version": version(),
                "protocol": "MCP", "transport": "streamable-http",
                "features": {"sessions": false, "notifications": false, "resumability": false}
            }))
            .into_response(),
            (&Method::POST, "/mcp") => self.post(req).await,
            (_, "/mcp") => (
                StatusCode::METHOD_NOT_ALLOWED,
                [(header::ALLOW, "POST, OPTIONS")],
                axum::Json(error(&V::Null, -32601, "Stateless mode accepts POST only")),
            )
                .into_response(),
            _ => StatusCode::NOT_FOUND.into_response(),
        };
        let h = response.headers_mut();
        if let Some(origin) = origin {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
            h.insert(header::VARY, "Origin".parse().unwrap());
        }
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "POST, OPTIONS".parse().unwrap(),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version, Last-Event-ID"
                .parse()
                .unwrap(),
        );
        h.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "MCP-Session-Id".parse().unwrap(),
        );
        response
    }
    async fn post(&self, req: Request<Body>) -> Response {
        let (parts, body) = req.into_parts();
        let bytes = match timeout(Duration::from_secs(30), to_bytes(body, MAX)).await {
            Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
            Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Ok(Ok(bytes)) => bytes,
        };
        let Ok(r) = serde_json::from_slice::<V>(&bytes) else {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(error(&V::Null, -32700, "Parse error")),
            )
                .into_response();
        };
        let headers = &parts.headers;
        let get = |key: &str| headers.get(key).and_then(|h| h.to_str().ok()).unwrap_or("");
        let accept = get("accept").to_ascii_lowercase();
        if !accept.contains("application/json") || !accept.contains("text/event-stream") {
            return StatusCode::NOT_ACCEPTABLE.into_response();
        }
        if !get("content-type")
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .eq_ignore_ascii_case("application/json")
        {
            return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
        }
        let version = get("mcp-protocol-version");
        if !version.is_empty() && !VERSIONS.contains(&version) {
            return StatusCode::BAD_REQUEST.into_response();
        }
        let reply = self
            .shared
            .lock()
            .await
            .rpc(&r, &mut Session::default())
            .await;
        match reply {
            Some(v) => (
                [
                    (header::CONTENT_TYPE, "text/event-stream"),
                    (header::CACHE_CONTROL, "no-cache"),
                ],
                format!("event: message\ndata: {v}\n\n"),
            )
                .into_response(),
            None => StatusCode::ACCEPTED.into_response(),
        }
    }
    pub fn router(self) -> Router
    where
        P: 'static,
    {
        let shared = Arc::new(self);
        Router::new().fallback(move |req: Request<Body>| {
            let shared = shared.clone();
            async move { shared.handle(req).await }
        })
    }
}
pub async fn http<P: Provider + 'static>(service: Service<P>) -> Res<()> {
    let port = env("REDDIT_BUDDY_PORT")
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .unwrap_or(3000);
    let mut host = env("REDDIT_BUDDY_HOST");
    if host.is_empty() {
        host = "127.0.0.1".into()
    }
    let list = |k| {
        env(k)
            .split(',')
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let mut hosts = list("REDDIT_BUDDY_ALLOWED_HOSTS");
    let listener = tokio::net::TcpListener::bind((host.as_str(), port))
        .await
        .map_err(|_| "Cannot bind HTTP listener")?;
    let address = listener.local_addr().map_err(|_| "Missing bound address")?;
    if address.ip().is_loopback() {
        if hosts.is_empty() {
            hosts = vec![
                format!("{address}"),
                format!("localhost:{port}"),
                format!("127.0.0.1:{port}"),
                format!("[::1]:{port}"),
            ]
        }
    } else {
        eprintln!(
            "Warning: non-loopback HTTP has NO authentication. Use only on a trusted network."
        )
    }
    let router = Http {
        shared: Mutex::new(service),
        hosts,
        origins: list("REDDIT_BUDDY_ALLOWED_ORIGINS"),
    }
    .router();
    eprintln!("Listening on http://{address}/mcp");
    axum::serve(listener, router)
        .await
        .map_err(|_| "HTTP server failed".into())
}

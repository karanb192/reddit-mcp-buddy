# Run the Rust server

Build from the repository root with stable Rust and Cargo. Point your MCP client's command at the resulting executable. The binary runs without Node.

```sh
cargo build --manifest-path rust/Cargo.toml --locked --release
./rust/target/release/reddit-mcp-buddy
```

The default transport is stdio. For [stateless HTTP](../README.md#http-mode), run the binary with `--http` and connect to `http://127.0.0.1:3000/mcp`. HTTP has no authentication. Keep it on loopback. The [transport](src/rpc.rs) accepts JSON requests over POST and returns server-sent events. Each request gets a fresh session. Calls run serially against one cache and request counter, so a slow request can delay others.

## Credentials and posting

Use [existing approved credentials](../README.md#authentication) and the same [environment settings](../README.md#settings). The [client](src/api.rs) prefers environment variables, reads an existing `auth.json` as a fallback and refreshes tokens in memory. Use the TypeScript CLI for `--auth` and `--oauth`. Without credentials only the local glossary works.

[Posting](../README.md#posting-v120) stays off by default. Run only one write-enabled process per account. Each process has its own [write limits and duplicate records](src/write.rs). They reset on restart. HTTP never exposes the posting tools. A client with form elicitation must confirm each submission. With other clients a repeat can submit, so require human approval for every tool call. If the outcome is uncertain, check Reddit before retrying.

## What differs

- This is an experimental source build. It reports the repository's MCP version. It has only been tested with offline fixtures and local MCP clients.
- The [tool definitions](contract.json) match TypeScript. Error and advisory wording can differ. [Title checks](src/write.rs) warn when the Rust regex engine cannot evaluate a moderator pattern. Successful writes clear the whole cache.
- The [owner lock](../README.md#nsfw-content) also withholds rules and post preflight when the community has no safe mark. [Image downloads](src/images.rs) reject user information and nonstandard ports. [Comment targets](src/posts.rs) reject ambiguous paths.
- The [provider interface](src/provider.rs) describes records, identity checks, individual image requests and typed submissions. The server checks write eligibility, meters each image request, validates redirect targets and identifies the format from the bytes. Providers supply Reddit content fields, flat listing arrays and nested comment arrays. The [Reddit adapter](src/api/reddit.rs) translates endpoints, forms and response envelopes. The [test double](src/tests.rs) implements that interface without any HTTP client. Only Reddit's own API is available in the binary. Its [access restrictions](../README.md#who-can-use-this-server) still apply.

## Verify locally

The first build fetches dependencies. Tests use synthetic data and disposable homes. The [contract check](contract.mjs) compares tool schemas, descriptions, instructions and glossary entries against the TypeScript source. The [smoke test](smoke.mjs) runs the debug binary with the existing MCP client over both transports.

```sh
npm ci
node --import tsx rust/contract.mjs
cargo build --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml
node rust/smoke.mjs
```

CI runs the tests with [coverage instrumentation](coverage.sh) and requires every line, function and region in the write module to run. To reproduce it with rustup and jq, run `rustup component add llvm-tools-preview` followed by `bash rust/coverage.sh`.

When the TypeScript contract changes, review the output of `node --import tsx rust/contract.mjs --print` before updating the snapshot and Rust handlers together.

This is TypeScript or JavaScript source. Decide first where it runs (browser, server route, serverless function, extension, CLI) by tracing its importers, then review the behaviour the change introduces.

Security
- Server and function code: every route, action and handler needs the caller's identity checked and the object it touches scoped to that caller. Trace ids from the request to the query. Check webhook signature verification over the raw body.
- Injection: caller-influenced values in SQL or query builders, shell commands, file paths, redirects, fetched URLs (SSRF), templates and HTML (`dangerouslySetInnerHTML`, `innerHTML`).
- Secrets: server-only keys imported into client bundles or exposed through public environment prefixes, logged, or returned in responses and error bodies.
- Browser and extension code: message origin checks for `postMessage` and extension messaging, and storage of keys or tokens in local storage.
- Money and other exact quantities use integer or decimal types, never floating point.
- Unvalidated external data cast to a type and trusted; prototype pollution through object merging of caller data.

Performance
- Server: queries or remote calls inside loops, sequential awaits that could be bounded-concurrent, unbounded result sets, missing timeouts and missing caching or cache keys that leak across users.
- Serverless: work at module load, large bundles, and connections opened per invocation.
- Client: re-renders from unstable props or context, effects that refetch on every render, large dependencies added to the bundle, and unvirtualised long lists.

Correctness and concurrency
- Unhandled promise rejections, floating promises, errors swallowed in `catch`, and missing cancellation of superseded requests that lets a stale response overwrite a newer one.
- Races between concurrent handlers on shared state, non-idempotent retries, and double submission.
- Null and undefined paths the types hide through `any`, non-null assertions or casts.

Report a design concern only with the concrete failure it leads to. Do not report naming, formatting or comment preferences.

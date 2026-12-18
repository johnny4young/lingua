---
title: HTTP workspace
description: Send HTTP, WebSocket, and SSE requests, chain variables across environments, assert responses, and query JSON or CSV payloads in SQL.
order: 4
section: workspaces
keywords: [http, api, rest, curl, postman, har, websocket, sse, variables, environments, assertions, snapshots, sql bridge]
---

Open the HTTP workspace with `Cmd/Ctrl+Shift+K` (or **New → HTTP** on Start). Build REST, GraphQL, WebSocket (`ws://` / `wss://`), and Server-Sent Events requests alongside your code without switching tools.

## Creating and importing requests

- **Quick start:** On an empty request, pick **GET a JSON response**, **POST a JSON body**, or paste a `cURL` command directly into the URL field to populate method, headers, and body automatically.
- **Import collections:** Open **Import from Postman or cURL** at the bottom of the request list, or drag and drop a `.har` or Postman `.json` file anywhere onto the Lingua window. Sensitive auth and cookie headers are blanked on import.
- **Git-friendly `.lingua/` sync:** With a project folder open, export and import secret-free request definitions (`.lingua/http/*.json`) from the request rail or Command Palette so your team can version requests without leaking tokens.

## Variables, environments, and chaining

Lingua resolves `{{variable}}` placeholders across three scopes in strict precedence order:

1. **Request (`Vars` tab)** — overrides everything else for that request.
2. **Active environment** — e.g. `dev`, `staging`, `prod` (color-coded; `prod` defaults to red).
3. **Collection** — shared defaults across all requests.

Unresolved `{{variables}}` highlight in red and block `Send` until defined so you never fire a broken URL.

### Response chaining

Any variable captured from another request's **Capture** tab turns into a live chain tag (for example `response(Login) · token`):

- Click the tag to choose **Use last response**, **Send source first**, or **If older than 5 min**.
- Click **Run chain** to execute upstream requests in sequence before sending the active one.
- Variables whose names look like credentials (`token`, `jwt`, `auth`, `session`, `cookie`) are automatically treated as secrets and masked in saved responses and snapshots.
- On Desktop, secret variables are encrypted in the OS keychain. On Web, secrets remain in browser local storage.

## Tests, snapshots, and pipelines

- **Assertions (`Tests` tab):** Write readable checks such as `status == 200`, `duration < 300 ms`, or `body.items[0].status == "healthy"`. Click **suggested** to generate starter checks from the latest response.
- **Response snapshots:** Toggle **Snapshot** on a response to save status and body (up to 256 KB) as a baseline. Later runs diff by JSON path or line, with built-in scrubbers ignoring timestamps, UUIDs, and `*_id` fields.
- **Pipelines:** Open **Pipelines** above the request list to run saved requests in sequence with per-step timing bars, captured values, and optional **Stop after a failure**.

## Inspecting responses and bridging to SQL or JS

- **JSON tree and table view:** Arrays of objects with up to eight shared keys render as a sortable table; press `T` to toggle between table and tree, or hover any value and press `C` to capture it as a variable.
- **Timing breakdown (Desktop):** View DNS, Connect, TLS, Waiting, and Download phases plus redirect count. (The web build reports total time only.)
- **Query in SQL:** For JSON (arrays, `{ data: [...] }` envelopes, or objects), NDJSON, and CSV responses, click **Query in SQL** to load the payload into a collision-free Local DuckDB table and open a ready-to-run `SELECT` with Instant SQL active.
- **Open as JS tab:** Generate a JavaScript `fetch` tab from any request. Detected secrets stay as `{{placeholders}}` in a top-level `vars` object so credentials are not written to session history.

## Offline behavior

When your device is offline, requests to `localhost`, private addresses, and `.local` hosts still send normally. Internet requests offer **Queue and send when online**: safe read methods (`GET`, `HEAD`, `OPTIONS`) replay automatically when connectivity returns, while write methods wait for **Send now**.

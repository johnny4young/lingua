---
title: Offline mode
description: What runs without network access in Desktop and Web builds, what needs an initial cache, and how offline indicators behave.
order: 8
section: guide
keywords: [offline, air-gapped, network, cache, service worker, status bar, desktop, web, duckdb, pyodide, queue]
---

Lingua is designed so core coding, SQL analysis, and developer utilities keep working on a plane, train, or restricted network without waiting on cloud servers.

## What works completely offline

| Surface | Desktop app | Web app (`app.linguacode.dev`) |
| --- | --- | --- |
| JavaScript & TypeScript (Worker) | Always offline after install | Offline after initial online load |
| Python (Pyodide) | Always offline after install | Offline after first load + cached wheels |
| Ruby (WASM) | Always offline after install | Offline after first online Ruby download |
| Go, Rust, Node, Deno, Bun | Always offline once installed locally | Desktop-only |
| Local DuckDB SQL (JSON, ICU, Parquet) | Always offline after install | Offline after initial DuckDB + Parquet load |
| All 31 Developer Utilities | Always offline | Offline after initial load |
| Notebooks, Debugger, Timeline, Capsules | Always offline | Offline after initial load |
| License verification | Verified locally via Ed25519 | Verified locally via Ed25519 |
| Local AI (`localhost` / Ollama) | Works offline on loopback | Requires local server CORS |

## What requires a network connection

Some actions intentionally reach external hosts and cannot complete offline:

- **HTTP workspace** calls to public hosts (requests to `localhost`, private LAN addresses, and `.local` hosts still send normally while offline).
- **Remote database connections** (Postgres, MySQL, SQL Server, ClickHouse, Turso, Neon, Cloudflare D1) unless reachable on localhost/LAN.
- **Installing new dependencies** (npm packages, PyPI wheels, or downloading a new `GOTOOLCHAIN` version).
- **Remote AI endpoints** (**My endpoint** in Settings → Account → AI).
- **Starting a trial, claiming Education access, or downloading app updates.**

## Offline status bar and HTTP queue

- When your OS reports no connectivity, the status bar displays **Offline — everything keeps working** without interrupting you with a modal or toast. Hover the indicator to inspect the exact boundary.
- In the **HTTP workspace**, clicking Send on an internet-bound request while offline switches to **Queue and send when online**. When you reconnect, read-only methods (`GET`, `HEAD`, `OPTIONS`) send automatically while write methods wait for **Send now** so mutations are never replayed silently.

## Web caching boundary

The web app caches its own shell, versioned runtime assets (Pyodide, DuckDB, Ruby WASM), and installed Python wheels so repeat visits work offline. Responses from third-party APIs in the HTTP workspace or `fetch()` inside your code are **never** served from the offline cache — every send reaches the network fresh.

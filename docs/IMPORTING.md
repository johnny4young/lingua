# Importing external work

Lingua keeps imports confirm-first: external data is parsed into a read-only
preview, warnings describe any lossy conversion, and no workspace state changes
until you choose **Import**.

## HTTP requests and collections

The Import overlay accepts:

- cURL commands;
- Postman Collection v2.1 JSON, optionally paired with environment or globals
  exports;
- individual Bruno requests in classic `.bru` or OpenCollection YAML; and
- Bruno collection folders containing `bruno.json` or `opencollection.yml` at
  the root.

For Bruno folders, Lingua supports classic and OpenCollection request files in
the same collection. Folder names prefix request names in the flat HTTP request
list. Valid requests still import when other files in the folder are malformed
or use unsupported protocols (`trace`, `connect`, gRPC, or WebSocket); skipped
paths are listed in the preview so you can review what was left out. The
importer reads through the capability-scoped filesystem bridge, limits a
collection to 500 candidate files, 4 MiB of source, and 100 imported requests,
and releases the temporary folder capability after every attempt.

GraphQL requests from both classic `.bru` (`body:graphql` +
`body:graphql:vars`) and OpenCollection YAML (`graphql:` or `http.body` with
`type: graphql`) are combined into a single JSON request body. Lingua does not
read Bruno `environments/` files or hidden files. It does not execute imported
scripts, tests, or assertions; the preview warns when these are omitted.
Inherited collection/folder auth (`auth: inherit`), unsupported auth helpers,
multipart or file bodies, and non-default request settings also surface as
explicit warnings rather than silently changing a request. Review unresolved
variables and warnings before confirming.

Bruno documents the current folder layouts and migration-compatible mixed
formats in its [OpenCollection overview](https://docs.usebruno.com/opencollection-yaml/overview).

## Notebooks

The overlay imports Jupyter `.ipynb` v4 documents and Lingua `.linguanb`
documents. Jupyter imports may be lossy where the source contains unsupported
raw cells or rich outputs; `.linguanb` is Lingua's lossless notebook format.

## Playground share URLs

The Import overlay accepts share links from two providers with documented,
closed source contracts:

- **TypeScript Playground** (`typescriptlang.org/play`): Lingua decodes the
  [`#code/` or legacy `#src=` fragment](https://www.typescriptlang.org/play/handbook/URLs.html)
  locally. Its decoder stops before materializing output beyond the import
  ceiling, then verifies the exact UTF-8 byte length. The URL and source never
  leave the device.
- **Go Playground** (`go.dev/play/p/...` or `play.golang.org/p/...`): Lingua
  extracts only the opaque snippet id and requests
  `https://play.golang.org/p/{id}.go`, the official plain-text endpoint defined
  by the [Go Playground server](https://github.com/golang/playground/blob/master/edit.go).

Both paths stop at a read-only preview. Lingua creates one code tab only after
confirmation and never includes the URL or source in telemetry. Go requests
omit credentials and referrers, reject redirects, time out after seven seconds,
require a plain-text response, and enforce the 512 KiB limit both from
`Content-Length` and while streaming the body.

CodePen and JSFiddle project URLs are not accepted. Neither provider exposes a
stable public read API that fits this fixed-origin browser contract; use the
provider's export flow and import the resulting files instead. Lingua does not
route playground URLs through a generic server proxy.

## Run Capsules and Capsule Workspaces

The Capsule import overlay accepts both the stable single-source
`RunCapsuleV1` JSON and the additive `CapsuleWorkspaceV1` JSON. Both stop at a
read-only preview. The primary source opens only after confirmation; a Capsule
Workspace's supplemental files appear in a separate Files tab and open one at
a time without execution.

The **Save JSON for CLI** action in Settings → Account writes a single
`RunCapsuleV1`, not a Capsule Workspace or HTML document. You can import that
file for preview or validate it with `lingua capsule validate`; neither action
executes its source. `lingua capsule replay` is a separate, explicit execution
step for trusted files. See [`CLI_USAGE.md`](./CLI_USAGE.md#app--cli-save-validate-then-optionally-replay).

Capsule Workspaces are assembled locally from open code tabs selected by the
exporter. They contain portable relative paths only, never filesystem
capability identifiers or absolute host paths. The shared parser enforces 24
supplemental files, 256 KiB per file, 2 MiB total supplemental source, and a
6 MiB artifact cap. See [`CAPSULE_WORKSPACES.md`](./CAPSULE_WORKSPACES.md) for
the privacy review, integrity, and CLI boundaries.

## Browser and desktop behavior

Desktop selection uses Electron's capability-scoped filesystem bridge. The web
app uses the browser directory-picker API when it is available. A browser that
does not expose that API keeps single-file and paste import available and shows
an explanatory notice for folder selection.

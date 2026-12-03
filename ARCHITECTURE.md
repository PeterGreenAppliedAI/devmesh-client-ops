# Architecture

## Description

This document maps the source modules of the client operations service to their responsibilities and follows one client request from HTTP dispatch through durable storage to the rendered detail page. It is the entry point for anyone changing the code.

**Maintenance.** Future factory jobs maintain the `Description` section: when a module's responsibility changes or a new module appears, the job that made the change updates the relevant role paragraph and the request trace. Only the spec writer changes the `Rules` section; no factory job may edit, add, reorder, or reword a rule object, and no job may add a second `rules` fence.

### Startup and HTTP

`src/index.ts` owns the CLI and application lifecycle, and is the only place the process wires the pieces together. It opens exactly one store on the chosen data directory, calls `registerRoutes(store)` to build the route table, and hands both the store and that route table to `startServer`. `startApplication` opens the store first and starts the listener second, so a failure at either step closes everything already opened and leaves no listener or descriptor behind; normal shutdown closes the listener and then the store.

`src/server.ts` owns the listener and the whole request lifecycle. It binds the listener to an accepted loopback authority at the bound port. Before any route is looked up it applies its request checks: the single `Host` header must parse into one of the accepted loopback authorities, a supplied `Origin` must equal that authority's HTTP origin exactly (so a mixed `localhost`/`127.0.0.1` pair is refused), forwarded host and protocol headers are ignored, only `GET` and `POST` are allowed (`405` otherwise), and a `POST` without `Origin` is refused (`403`). It then selects the registered route with `dispatch(routes, path, method)`, and only after matching does it read the body: url-encoded forms go through the bounded `readForm` under `DEFAULT_MAX_BODY_BYTES` after `isFormContentType` accepts the declared type (`415` otherwise), while a route that opted into `bodyPolicy: "Multipart"` gets the bounded multipart reader and `decodeMultipart`. Bodies are refused from the declared length headers before any byte is buffered and are bounded again while arriving. An unregistered path or a wrong method is remembered during body checks and answered only after them (`404`/`405`); only when the body guards pass is the matched route's handler invoked with method, path, canonical origin, decoded form (empty for a GET), and any decoded file, plus the request's once-decoded query for the fixed Due GET alone. Response writing is centralised in `send`/`sendRouteResult`, which honour an already-settled request or a socket that another path owns. The three built-in routes are `appRoutes`: the home route renders the dashboard from `store.snapshot()` with the injected clock, the health route renders `health().status` inside the shared page shell, and the optional `due` slot serves the fixed, GET-only `/due` page, the only handler that receives the request's decoded query.

### Pages and HTML

`src/html.ts` supplies escaping, the document shell and form helpers, form errors, the internal redirect type, and the small composition primitives every page uses, so no page hand-assembles markup or invents its own redirect.

`src/layout.ts` owns navigation and ancestry: it builds the shared layout around page bodies and distinguishes path-based navigation (which section a request path belongs to) from snapshot-based navigation (which entities the current store snapshot can link to), so a page never guesses a link target that may not exist, and it derives the ancestry breadcrumb from the request path together with the store snapshot. The primary navigation lists Home, Due, Clients, Kanban, New client, Archived and every active client in both presentations; Due is a global page, so it carries no client ancestry and marks itself current by its own page title.

`src/dashboard.ts` selects and renders the home dashboard, choosing which entities and summaries it shows from a snapshot, and it is the only module that decides that selection. Its exported `selectDueTasks` is the one pure selector behind both the home date sections and the Due page: it returns the unfinished, dated tasks in display order, split into the overdue group (every date before the reference day) and the due-this-week group (the reference day through seven days later inclusive), narrowed by an optional owner string and client id that must match exactly. The home dashboard builds its `Overdue tasks` and `Tasks due soon` sections from the unfiltered result, counts those rows for its main-content `N overdue · M due this week` link to `/due`, and never keeps a separate notion of what needs attention.

`src/due-pages.ts` renders the Due page from one snapshot at one injected clock. It derives the local calendar day once, reads the optional `owner` and `client` query values by `get`, asks `selectDueTasks` for the two groups, and renders a labelled GET form plus the `Overdue` and `Due this week` sections as compact rows: each row links its task title to `/tasks/<encoded id>` and names the due date (a semantic `time` holding the stored `YYYY-MM-DD` with a readable label), the owner, the priority, the status and the task's actual client, engagement and optional project. The page offers no write action.

`src/hierarchy-pages.ts` owns the hierarchy route family: clients, engagements, and projects (the hierarchy records) get their list, new, and detail pages plus their create and update actions, and each successful POST hands an internal redirect back to the server. The registered clients create route is `clientsNew.post`, which validates the submitted form and calls `store.createClient`.

`src/work-pages.ts` owns the tasks and work-item route family: work items get their pages and their creation and update actions. `src/meeting-pages.ts` owns the meetings route family: meeting records get their pages and actions. `src/archive-pages.ts` owns the archive, restore, and archived-records pages, mapping the archive and restore actions to the pages that offer them. `src/kanban-pages.ts` owns the board views and task moves, mapping board rendering and the movement actions to the kanban record, so a movement posted from a page goes through the shared movement checks rather than page-local logic.

### Records, work, and kanban

`src/model.ts` defines the record types, their invariants and validation, and the shared errors the pages and store raise and catch.

`src/work.ts` is the work API surface: it re-exports the work-related model and store APIs — the work-record types and the operations that act on them — so callers depend on the work module rather than reaching into storage.

`src/kanban.ts` selects scoped board groups from a snapshot (which items belong to a board for a scope) and shares the scope and movement checks it uses with the store, so both direct and inherited moves pass the same checks.

`src/archive.ts` owns archive state and distinguishes direct archive state recorded on an entity from inherited archive state that follows from an archived parent.

`src/activity.ts` owns the journal: it handles journal validation, retention of the journal it keeps, and recent-activity selection for the dashboard.

### Storage

`src/store.ts` owns the committed state and the snapshots handed to pages, a serialized queue through which every mutation runs, and the on-disk `workspace.json` contents. `workspace.json` persists exactly four categories: the records themselves (`clients`, `engagements`, `projects`, `tasks`, `items`, `meetings`), the counters (`nextIds`, `nextActivityId`), the transcript metadata (`transcripts`) that points at already-published originals, and the activity journal (`activity`). The immutable original bytes themselves are not in `workspace.json`; they live in `originals/`, the sibling directory in the owned data directory that holds the immutable bytes under their SHA-256 names. Every mutation is queued, applied to a draft copy of the state, validated, and only then made durable: written to a temporary file, fsynced, closed, atomically renamed over `workspace.json`, with the directory flushed on Linux, and only after that is the new committed state published to readers.

`src/workspace-lock.ts` gives one writer ownership of the canonical workspace directory using a Linux abstract Unix-domain socket, so two processes cannot own the same workspace and locks do not survive as stale files after a crash.

`src/transcript-files.ts` owns the immutable originals: it stores them under content-addressed SHA-256 names in `originals/` (the location of the immutable bytes, beside `workspace.json` in the owned data directory) and verifies the bytes it wrote before reporting an original as published.

### Transcript submission and extraction

`src/transcript-import-pages.ts` serves import forms and handles submissions, rendering the submission pages that report import outcomes. `src/transcript-multipart.ts` decodes the bounded form fields and the single file of a multipart submission, refusing anything over the inclusive whole-body limit and returning prototype-less fields plus the file only after decoding succeeded. `src/transcript-import.ts` validates the shape of a submission and hands a well-formed one to the service.

`src/transcript.ts` covers the submission kinds themselves: pasted text, UTF-8 TXT and Markdown files, canonical transcript identity, and the passages a transcript is split into.

`src/docx-zip.ts` performs the ZIP preflight on a DOCX container before any parser sees it. `src/transcript-docx.ts` extracts transcript text from DOCX through Mammoth. `src/transcript-pdf.ts` extracts transcript text from PDF through PDF.js (`pdfjs-dist/legacy/build/pdf.mjs`).

### Transcript persistence and reading

`src/transcript-store.ts` coordinates extraction, engagement-scoped deduplication, original-file publication, and metadata commits through the open workspace store's queue, so an import is one queued mutation: it publishes and verifies the immutable original first and only then commits the metadata that references it, which is why no committed record can point at bytes that failed verification.

`src/transcript-source-pages.ts` serves the reading side — source views, passages, and original-byte downloads — resolving a source through the store and streaming the verified original.

`src/search-text.ts` is the literal matcher that sits ahead of that reading path: a caller compiles a query once with `compileSearch`, then ranks any candidate text, and may ask the same compiled matcher for a plain-text passage excerpt around the first occurrence. The query and each candidate are whitespace-normalized independently, matching is a Unicode case-insensitive literal match, and the excerpt keeps the original case of the passage with 32 code points of context on each side plus one `…` on any side where text was omitted.

`src/workspace-search.ts` sits on top of that matcher as the workspace search selector: `selectWorkspaceSearch(snapshot, query)` compiles the query once with `compileSearch` and returns all seven groups — `clients`, `engagements`, `projects`, `tasks`, `items`, `meetings` and `passages` — each `{ total, hits }`, with `total` the exact number of eligible matches and `hits` at most 20 best rows per group (140 overall). A blank query returns seven empty groups before reading any snapshot property. For a real query the selector reads the snapshot once, in place and without mutation or caching: it builds request-local id maps for clients, engagements, projects and visible meetings, so each candidate's ancestors and visibility cost a bounded map lookup rather than a hierarchy scan. Visibility follows `src/archive.ts` — `archived === true` on a record or on one of its current ancestors hides it, meetings inherit their parents' visibility, and a project's client is resolved through its engagement. Each record's primary field is matched first (`name` for clients, engagements and projects, `title` for tasks, items and meetings); only when that fails are its secondary fields tried one at a time, and any such match ranks 3. Enum values are searched in their stored spelling and their underscore-free display spelling, dates in their stored `YYYY-MM-DD` spelling, task due dates only when present, and fields are never concatenated. A record hit carries `{ id, title }` plus the ancestor names the record's own links reach under `client`, `engagement` and `project`. Passages are reached by walking `snapshot.transcripts ?? []` once: each transcript's visible meeting is looked up, then every stored passage of every source is matched with the excerpt requested, so a meeting hit alone never yields passages and one row comes back per stored passage, carrying the passage id, the source filename, the meeting ancestors, `meetingId`, `meetingTitle`, `transcriptId`, `sourceId` and the excerpt. Ordering compares rank and then raw ids, with passages additionally ordered by meeting, transcript and source id, the numeric passage range start and the raw passage id; the group buffers are private to one call, bounded, and insertion-sorted as hits arrive, so no full match set is ever collected or sorted.

### Worked trace: `GET /due?owner=R%26D+%2B+Ops` on a running server

1. The browser submits the Due page's own filter form: a native `GET` to `/due` with `owner=R%26D+%2B+Ops`. `src/server.ts` reads the single `Host` header, parses it, finds it among the accepted loopback authorities, and accepts the method, so no `403` or `405` applies; a `GET` carries no body, so the form guards do not run and `form` stays empty.
2. The raw target is split at its first question mark: `path` is exactly `/due` and the substring from that mark, delimiter included, is kept beside it. `dispatch(routes, path, method)` accepts the fixed `due` slot that `appRoutes` registered only because this is a `GET`, and no extension lookup runs; any other method on that path is refused there with `405` and `Allow: GET`, after the ordinary body guards, and never reaches the handler.
3. Because this is the accepted fixed Due `GET`, the substring is handed whole to `URLSearchParams`, which drops its own leading delimiter and decodes the rest once: a doubled mark therefore leaves `owner` unread rather than truncating a value, and a raw `?` inside a value stays part of it. The result is passed to the handler as `query`. Every other route keeps its prior request shape: a query-free `path`, an empty `form` and no `query` field.
4. `renderDuePage(store.snapshot(), clock(), query)` in `src/due-pages.ts` reads `clock()` once for the local calendar day, reads `owner` through `query.get`, so a repeated key takes its first value and an unrelated key such as `today` has no effect, and calls `selectDueTasks` from `src/dashboard.ts` with `{ owner: "R&D + Ops" }`. The selector returns the matching overdue and due-this-week tasks sorted by due date then id, leaving the snapshot untouched.
5. The page renders the filter form with that owner selected, both result groups as rows, and `renderPage("Due", body)`. `src/server.ts` writes the page through `sendLayoutPage`, which builds the layout from the accepted path and the snapshot: `src/layout.ts` marks Due current in the phone menu and the laptop sidebar and carries no client ancestry. The response is `200 HTML` with the shared page headers, including the content-security policy.

### Worked trace: `POST /clients/new` in a fresh workspace

A fresh workspace is empty: `src/index.ts` opens a store with no clients, `registerRoutes(store)` builds the route table including the hierarchy POST route for `/clients/new`, and `startServer` binds the loopback listener.

1. The client sends `POST /clients/new` with `Host: 127.0.0.1:<port>` (an accepted loopback authority), a matching `Origin: http://127.0.0.1:<port>`, `Content-Type: application/x-www-form-urlencoded`, and body `name=Acme`.
2. `src/server.ts` reads the single `Host` header, parses it, and finds it among the accepted loopback authorities; the supplied `Origin` equals that entry's origin, so neither `403` applies. `POST` is allowed and `Origin` is present, so the method and origin checks pass.
3. `dispatch(routes, path, method)` selects the registered hierarchy POST route for `/clients/new`. It is not a multipart route, so `isFormContentType` accepts the declared type and `readForm` decodes `name=Acme` within `DEFAULT_MAX_BODY_BYTES`. The path is registered and the method matches, so the handler is invoked with the decoded form.
4. The registered `clientsNew.post` handler in `src/hierarchy-pages.ts` validates the submitted form and calls `store.createClient`. That call is enqueued, so it runs alone against a draft of the committed state; the queue allocates the identifier `client-1`, validates the client with `parseClient` from `src/model.ts`, and records both the client and its create event on the same draft.
5. The store persists the draft: it writes a temporary file in the workspace directory, fsyncs it, closes it, atomically renames it over `workspace.json`, flushes the directory on Linux, and only then publishes the new committed state and releases the queue.
6. The handler returns an internal redirect; `src/server.ts` writes it as `303` with `Location: /clients/client-1`.
7. The follow-up `GET /clients/client-1` passes the same Host and origin checks, dispatches to the hierarchy detail GET route, which reads `store.snapshot()` (no queue, no I/O beyond the in-memory committed state), and answers `200` with HTML rendered in the shared layout from `src/html.ts` and `src/layout.ts`, containing `Acme`.

## Rules

A dependency is forbidden when **both** regexes of a rule match the edge. Each direct dependency is tested as an ordered pair of an importing file and an imported target.

- `from` is tested against the repository-relative importing filename **including** `.ts` — for example `src/work.ts`.
- `to` is tested against the resolved, extensionless repository path for a relative import — `./store.ts` imported from `src/work.ts` resolves to `src/store` — or against the unchanged external package specifier for a bare import (`node:fs` stays `node:fs`, and subpaths are preserved exactly, e.g. `pdfjs-dist/legacy/build/pdf.mjs`).

So `src/work.ts` importing `./store.ts` is the edge `src/work.ts` → `src/store`, which no rule forbids, because only the storage, transcript-store, transcript-files, and workspace-lock modules are barred from UI and HTTP targets and `src/work.ts` is not one of them. `src/store.ts` importing `node:fs` is the edge `src/store.ts` → `node:fs`, which no rule forbids either: the filesystem-boundary rule exempts the store on its `from` side (`src/(?!(store|transcript-files|workspace-lock)[.]ts$)`), because owning direct filesystem access is exactly what the store is for, while every other module may still reach `node:fs` only if its `to` side fails to match `^(node:)?fs(/|$)`. A rule fires only when both of its regexes match, so a fragment that matches one side alone is not a violation. Four of the five patterns are anchored with `^...$`; the exception is `model-leaf`'s `to` pattern `.+`, which is unanchored but still matches every target, so the leaf rule fires on every dependency of `src/model.ts`.

Type-only dependencies count: `import type { Store } from "./store.ts"` is an edge like any other, and so are re-exports (`export type`, `export { ... } from`, `export * from`). The rules constrain what a module may depend on, not how it spells the dependency.

The rules are copied unchanged from the specification:

```rules
[
  {"name":"model-leaf","from":"^src/model[.]ts$","to":".+","reason":"Shared record definitions and validators stand alone."},
  {"name":"storage-independent-of-ui","from":"^src/(store|transcript-store|transcript-files|workspace-lock)[.]ts$","to":"^src/([^/]+-pages|dashboard|html|layout|server|index)$","reason":"Persistence and workspace ownership are usable independently of pages, HTTP, and application startup."},
  {"name":"filesystem-boundary","from":"^src/(?!(store|transcript-files|workspace-lock)[.]ts$).+[.]ts$","to":"^(node:)?fs(/|$)","reason":"The workspace store, original-file store, and workspace lock own direct filesystem access."},
  {"name":"docx-parser-boundary","from":"^src/(?!transcript-docx[.]ts$).+[.]ts$","to":"^mammoth(/|$)","reason":"The DOCX adapter owns the dependency on Mammoth."},
  {"name":"pdf-parser-boundary","from":"^src/(?!transcript-pdf[.]ts$).+[.]ts$","to":"^pdfjs-dist(/|$)","reason":"The PDF adapter owns the dependency on PDF.js."}
]
```

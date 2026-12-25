# DevMesh Client Operations Workspace

Created by DevMesh Factory for the approved product specification product-443aeadff55e, revision 2 (sha256 6cf4a2753dc23adeb5df93c83cc2ac149412d595c079dc1f53bbcfaf31503971).

The factory bootstraps this repository from its reviewed node-npm template and then builds the product feature by feature, through reviewed pull requests.

No client data, transcripts, credentials or business records belong in this repository.

## Run the MCP stdio bridge from Claude Desktop over SSH

The application exposes its JSON operations (`POST /api/ops`, served by the running web app on loopback) to desktop AI clients through a small standalone MCP stdio process, `dist/mcp.js`. The bridge is a *client* of the web application: it reads the operation catalogue, advertises each operation as a tool, and forwards each call to the fixed loopback endpoint `http://127.0.0.1:<port>/api/ops`. It never opens the workspace store, takes the workspace lock, or writes to stdout except for MCP protocol frames, so it can be spawned directly by Claude Desktop over SSH. All validation, storage ownership and writes stay in the web process.

### Prerequisite: build on the remote machine

From the checkout on the machine that runs the web app (the examples use `/opt/client-ops` as the absolute remote path; replace it with your own):

```sh
cd /opt/client-ops
npm ci
npm run build
```

This produces `dist/index.js` (the web app) and `dist/mcp.js` (the bridge). The bridge needs `node` on the remote `PATH`; the examples use `/usr/bin/node` as the absolute path, so replace it if Node lives elsewhere on that host.

The bridge also starts through a symlink to the built entry. Node resolves the link to `dist/mcp.js`, so a differently named link runs the same bridge:

```sh
ln -s /opt/client-ops/dist/mcp.js /opt/client-ops/bridge.js
node /opt/client-ops/bridge.js --port 3000
```

Here `/opt/client-ops/bridge.js` is a symlink to `/opt/client-ops/dist/mcp.js`; a link with another name or location works the same way once it points at the built bridge. The direct launch `node dist/mcp.js --port 3000` below stays equally valid, and Claude Desktop may name either path.

### Run the web application separately

The bridge needs the web application already listening on the same port it is told to call. Start it in its own terminal or service on the remote machine:

```sh
node dist/index.js --port 3000
```

The port is the one **on the remote machine**. The default is `3000`; pass the same port to the bridge and to the web app.

### Prerequisite: noninteractive SSH login

Claude Desktop starts the bridge by running `ssh`. That command must succeed without any prompt, password or passphrase, so configure a key for the login account and confirm it works in a non-interactive session first:

```sh
ssh -T -o BatchMode=yes ops@example.invalid true
```

`BatchMode=yes` fails instead of prompting if the login is not already trustable. `-T` disables pseudo-terminal allocation so stdin/stdout carry MCP's JSON-RPC frames unmodified; that clean stdio is required — a banner, a login message or a startup log printed to stdout would corrupt the protocol stream. The bridge itself keeps stdout clean and reports startup failures on stderr only.

### Configure Claude Desktop

Open **Claude Desktop → Settings → Developer → Edit Config** (this opens `claude_desktop_config.json`, per the [local-server configuration guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers)), merge the following example into its `mcpServers` object, and restart Claude Desktop:

```json
{"mcpServers":{"client-ops":{"command":"ssh","args":["-T","-o","BatchMode=yes","ops@example.invalid","/usr/bin/node","/opt/client-ops/dist/mcp.js","--port","3000"]}}}
```

What to replace, and what is synthetic:

- `ops@example.invalid` — the synthetic SSH account and host. Replace both with your own login user and host name; keep none of these example values.
- `/opt/client-ops` — a synthetic absolute path on the **remote** machine. Both `/opt/client-ops/dist/mcp.js` and the remote build directory must be absolute paths to your real checkout on the remote host.
- `/usr/bin/node` — the absolute remote path of the Node 22+ binary that runs the bridge.
- `3000` — the remote port the web application is listening on; it must match the `--port` the running `node dist/index.js` was started with.

No credentials, real host names, SSH key paths or client records belong in this file or in the repository. Keep the SSH key in your own `~/.ssh/config` or agent; the config only names the account, command and remote paths.

### Try it and diagnose a stopped web app

After restarting Claude Desktop, ask which tools `client-ops` offers. The bridge advertises the whole closed catalogue of 35 tools from `src/ops-tools.ts` — twelve reads and twenty-three writes — so later catalogue additions appear the same way without bridge changes:

- **Lookups** — `list_clients` (an empty, closed object input), `get_client`, `get_engagement`, `get_project` and `get_meeting`.
- **Queries** — `search_records` (one literal, case-insensitive query over the six record groups), `list_open_tasks` and `list_due_tasks` (overdue and the next seven days from the server's local today).
- **Hierarchy creates** — `create_client`, `create_engagement` and `create_project`.
- **Work creates** — `create_task`, `create_work_item` and `create_meeting`.
- **Status updates** — `set_task_status` and `set_work_item_state`.
- **Task edit** — `patch_task` (one closed partial edit of a visible task's title, status, priority, owner, due date, context or project link, returning the saved task beside the fields that actually changed).
- **Work-item and meeting edits** — `patch_work_item` (one closed partial edit of a visible work item's title, kind, state, context or project link) and `patch_meeting` (one closed partial edit of a visible meeting's title, date, notes or project link), each returning the saved record beside the fields that actually changed.
- **Rate setters** — `set_client_rate` (set, change or clear one visible client's own hourly rate) and `set_engagement_rate` (set, change or clear one visible engagement's own hourly rate override), each returning the saved detail beside the stored own-rate change.
- **Task notes** — `add_task_note` (append one dated note to a visible task and return it) and `list_task_notes` (the complete dated log of one visible task, newest first).
- **Transcript attachment** — `attach_transcript` (one meeting id and plain text, inside an inclusive 10 MiB content allowance; Word and PDF uploads stay on the web import pages).
- **Time entries** — `create_time_entry` (one assistant-sourced entry under the usual placement rules), `update_time_entry` (a partial edit of one visible unlocked entry) and `list_time_entries` (the shared time query with its hierarchy, date, type, state and unbilled filters and its client and overall totals).
- **Invoices** — `build_invoice_memo` (the read-only preview text for a literal suffix and an inclusive period), `set_time_entries_invoice` (one atomic full-number stamp over a nonempty array of distinct entry ids, returned in request order) and `clear_time_entry_invoice` (one entry cleared back to an empty invoice number).
- **Stopwatch** — `start_timer` (optional `clientId`, `engagementId`, `projectId`, `kind` and single-line `note`), the two pause transitions `pause_timer` and `resume_timer`, the read `get_running_timer` and the stop `stop_timer` (optional `description` and an ISO `endedAt` with an explicit timezone).

Calling `list_clients` returns one text block containing the JSON result: the active clients of the workspace in stored order, each with its `id`, `name` and `scope`. Supplying an argument the operation does not accept, such as `{"archive":true}`, returns an error result naming the unsupported field, and the session stays usable.

The lookup sequence Claude follows is `list_clients`, then `get_client` for one stored id, then `get_engagement` for a single engagement. `get_client({clientId})` answers the client's full stored profile — including its own stored `hourlyRate` in dollars, a number with zero kept or `null` when the client carries no stored price — beside each visible engagement and its visible projects. Every engagement in that reply, and the `engagement` detail `get_engagement({engagementId})` returns, carries three pricing fields: `hourlyRate`, the engagement's own stored dollar amount (zero kept, `null` when unset); `applicableRate`, the amount a new entry under that engagement would take; and `rateSource`, which record supplied it — `"engagement"`, `"client"` or `null`. Reading the pair tells the three states apart:

- an **inherited** rate: the engagement has no price of its own while its client charges $120, so the engagement reads `"hourlyRate":null,"applicableRate":120,"rateSource":"client"` and `client.hourlyRate` is `120`;
- an **explicit engagement zero**: the engagement is priced at zero, which wins over the client rate, so it reads `"hourlyRate":0,"applicableRate":0,"rateSource":"engagement"`;
- an **unpriced engagement**: neither record carries a price, so `client.hourlyRate` is `null` and the engagement reads `"hourlyRate":null,"applicableRate":null,"rateSource":null`.

An engagement priced the same as its client still reports `"rateSource":"engagement"`, because the engagement's own stored number is what applies. All of these lookups are reads: they leave the committed workspace document and the activity journal unchanged.

The three hierarchy creates build a workspace up from an empty store, one direct parent at a time, so each returned id is the id the next call reuses:

1. `create_client({name})` takes a nonblank `name` and optional `background`, `contacts`, `stakeholders`, `requirements` and `objectives` profile text. It returns `{ client }` whose `client.id` (for example `client-1`) is the `clientId` the next call needs.
2. `create_engagement({clientId, name})` requires the exact visible `clientId` of an existing client — from `list_clients`, `create_client` or `get_client` — and a nonblank `name`, and accepts `objectives` and `status`. It returns `{ engagement }` with its `engagement.id` (for example `engagement-1`) for the next call. A client with zero, one or several engagements is equally valid, and no work-placement inference runs.
3. `create_project({engagementId, name})` requires the exact visible `engagementId` of an existing engagement — from `get_client`, `get_engagement` or `create_engagement` — and a nonblank `name`, and accepts `objectives` and `status`. It returns `{ project }`, which inherits its client through that engagement.

Both child statuses are `planned`, `active`, `on_hold` (shown in the web app as **On hold**) or `completed`, defaulting to `planned` when omitted, and omitted profile text and objectives default to empty text. Supplied strings are stored exactly as given, including surrounding whitespace and line breaks, and empty optional text is stored as the empty string. A missing or archived parent answers 404 with `Unknown client <clientId>.` or `Unknown engagement <engagementId>.`, and an engagement under an archived client is hidden; a blank name answers 400 with `Name is required` and an invalid status with `Choose a valid status`, the same wording the forms show. Extra fields — `id`, `archived`, a second parent, or edit fields — are refused with `Unknown argument: <field>.`.

The three work creates take a placement — `clientId`, `engagementId` or `projectId`, at least one — and copy the fields they are given: `create_task` needs a nonblank `title` and accepts `status`, `priority`, `owner`, `dueDate` (a real `YYYY-MM-DD` day) and `context`; `create_work_item` needs `title` and `kind` (`decision`, `question`, `blocker`, `commitment`, `waiting`, `follow_up`) and accepts `context` and `state`; `create_meeting` needs `title` and `date` and accepts `notes`. `clientId` alone resolves only when that client has exactly one effectively visible engagement — when it has several, the refusal names the choices, so supply `engagementId` as well. A `projectId` resolves its stored engagement and client, so the other two may be omitted, and any supplied parent that disagrees with that stored chain is refused. Omit `projectId`, or pass the empty string, to place the record under the engagement with no project.

The two existing status updates take only their two required string fields and can change nothing else:

- `set_task_status({taskId, status})` accepts `open`, `in_progress` (shown in the web app as **In progress**), `waiting` and `done`, and every move between them is allowed, including reopening a done task.
- `set_work_item_state({itemId, state})` accepts `open` and `closed`, and reopening a closed item is allowed.

Each returns the committed `{ task }` or `{ item }` with its named scope (client, engagement and project) and keeps every other field — title, placement, owner, due date, context — as stored. The supplied ID must be an exact visible id: an absent or effectively archived record answers 404 naming the requested task or work item. Any extra field, such as `title`, `owner`, `parentId`, `archived` or `clearProject`, is refused with `Unknown argument: <field>.`, so a status change can never submit a second edit. An invalid status or state is refused with `Choose a valid status` or `Choose a valid state`, the same wording the record's own form shows.

`patch_task({taskId, …})` is the one partial task edit and takes the required nonblank `taskId` plus any of the seven editable string properties `title`, `status`, `priority`, `owner`, `dueDate`, `context` and `projectId`; a request carrying only `taskId` answers 400 with `Supply at least one field to change.`. It copies only the supplied properties into the store's own partial task edit — omitted properties keep their stored value — and returns `{ task, changes }`: the saved task with its stored links and named scope, beside a change map holding only the fields that actually differ. A date-only edit of a task titled `Prepare outline`, status `waiting`, priority `high`, owner `Mira`, context `Keep the appendix`, due `2026-12-24`, linked to `client-1`/`engagement-1`/`project-1` and carrying the dated note `Outline approved` is:

```json
{"operation":"patch_task","arguments":{"taskId":"task-1","dueDate":"2026-12-28"}}
```

and answers `{"result":{"task":{"id":"task-1",…,"dueDate":"2026-12-28","scope":{…}},"changes":{"dueDate":{"old":"2026-12-24","new":"2026-12-28"}}}}`: every other stored field, the named scope and the note log stay as they were. Each entry of `changes` is `{ old, new }` with `null` for a value the record did not carry, identical fields are absent, and a submission that matches what is stored answers `changes: {}` and records no activity.

`title`, `owner` and `context` are stored literally, so surrounding whitespace and line breaks are kept; an empty `owner` or `context` clears that text, and a blank `dueDate` removes the optional date while a nonblank one must be a real `YYYY-MM-DD` day. `status` is one of `open`, `in_progress` (shown as **In progress**), `waiting` or `done` and `priority` is one of `low`, `normal` or `high`; a blank or invalid enum is refused with `Choose a valid status` or `Choose a valid priority`, a blank title with `Title is required` and a malformed or impossible date with `Enter a valid date for due date`, the wording the task form shows. Supplying `context` replaces the complete stored context rather than appending to it, so read the task first with `list_open_tasks` for unfinished tasks, `get_engagement` for visible tasks in the engagement or `get_project` for visible tasks linked to the project — those task results include the task with its current context — and resend the existing text you want preserved, including `Keep the appendix` for `task-1` if it should survive. Task notes stay separate: the operation never edits or deletes them, and `add_task_note` and `list_task_notes` remain the way to read and append them. `projectId` selects the task's project within its stored engagement: omit it to leave the link untouched, pass the empty string to clear the link, or pass a visible project id of that same engagement — a missing or hidden project answers `No project with id "<projectId>"`, another engagement's project is refused as `Project "<projectId>" does not belong to Engagement "<engagementId>"`, and a whitespace-only id answers `Project must be a nonblank project id`. The task's client and engagement are immutable, so `clientId`, `engagementId`, `clearProject`, `finishedOn`, `notes`, `archived` and every other undeclared property are refused with `Unknown argument: <field>.`, and a missing or effectively archived task — archived directly or through an archived ancestor — answers 404 with `Unknown task <taskId>.`. Moving `status` into `done` stamps the server-owned completion date `finishedOn` with the commit's local calendar day and reports it in `changes`; leaving `done` removes it and reports that removal, while a repeated `done` changes nothing. A refused edit leaves the snapshot, the committed document and the activity journal unchanged.

`patch_work_item({itemId, …})` and `patch_meeting({meetingId, …})` are the same pattern for the other two work families. Both are closed object schemas: the required nonblank exact stored id — `itemId` from `get_engagement`, `get_project` or `create_work_item`, and `meetingId` from `get_meeting`, `get_engagement`, `get_project` or `create_meeting` — plus any of the family's editable string properties, and nothing else.

- `patch_work_item` accepts `title`, `kind` (`decision`, `question`, `blocker`, `commitment`, `waiting`, `follow_up`), `state` (`open`, `closed`), `context` and `projectId`.
- `patch_meeting` accepts `title`, `date` (a required stored calendar day in `YYYY-MM-DD` form, which cannot be cleared), `notes` and `projectId`.

A request carrying only the id answers 400 with `Supply at least one field to change.`. Only the supplied properties reach the store's own partial edit, so omitted properties keep their stored value and the record's links, completion date and transcript sources stay as they were; `patch_meeting` rewrites the meeting's stored notes text only, and attached transcripts stay distinct and untouched. Supplied text is stored literally — surrounding whitespace and line breaks are kept — and replaces the complete stored field, so read the work item with `get_engagement` or `get_project` or the meeting with `get_meeting` first and resend the text the user did not ask to change; an empty `context` or `notes` clears it. `patch_work_item` keeps an existing `finishedOn` on a title-only edit, stamps it with the commit's local calendar day when the item closes and removes it when it reopens; the task change-map convention applies unchanged: each entry is `{ old, new }` with `null` for a value the record did not carry, identical fields are absent and a same-value submission answers `changes: {}` and records no activity.

A supplied `projectId` follows the task rule: omit it to keep placement, pass `""` to clear the link back to no project, or pass a visible project id of the record's own engagement. A missing or hidden project answers `No project with id "<projectId>"`, another engagement's project is refused as `Project "<projectId>" does not belong to Engagement "<engagementId>"`, and a whitespace-only id answers `Project must be a nonblank project id`. Parent links, `clearProject`, archive flags, completion dates, transcript fields and every other undeclared property are refused with `Unknown argument: <field>.`. Validation stays with the store and is reworded as the forms show it: a blank title answers `Title is required`, an invalid kind `Choose a valid kind`, an invalid state `Choose a valid state` and a malformed or impossible meeting date `Enter a valid date for date`. A missing or effectively archived target — archived directly or through an archived client, engagement or project — answers 404 (MCP `isError: true`) with `Unknown work item <itemId>.` or `Unknown meeting <meetingId>.`, and a refused edit leaves the snapshot, the committed document, the transcripts and the activity journal unchanged.

`set_client_rate({clientId, …})` and `set_engagement_rate({engagementId, …})` share the same `{ record, changes }` reply shape as the three patch operations, so each answers `{ client, changes }` or `{ engagement, changes }` with the saved detail from `clientDetail` or `engagementDetail` beside a change map that holds at most the one key `hourlyRate` as `{ old, new }`, using `null` for a price the record did not carry; a repeated price, or clearing an already unset rate, answers `changes: {}` and records no activity, and a derived fallback never becomes a second change key. Each is a closed object schema holding the required nonblank exact stored id — `clientId` from `list_clients`, `get_client` or `search_records`, and `engagementId` from `get_client`, `get_engagement`, `get_project`, `list_open_tasks`, `search_records` or `create_engagement` — plus exactly one of a numeric `hourlyRate` (a dollar amount with at most two decimals, where an explicit `0` records unpaid work and an engagement's `0` stays a zero override) or `clearRate: true`. A request carrying the id alone answers 400 with `Supply at least one field to change.`; supplying both keys, or `clearRate: false`, answers `Supply either hourlyRate or clearRate: true.`; a string price and JSON `null` are invalid arguments. Names, profile text, objectives, status, rounding rules, parent links and archive flags are refused with `Unknown argument: <field>.`.

With `client-1` named **Juniper Lantern** initially unpriced and its engagement `engagement-1` also unpriced, the three client calls set, change and clear the own price:

```json
{"operation":"set_client_rate","arguments":{"clientId":"client-1","hourlyRate":100}}
{"operation":"set_client_rate","arguments":{"clientId":"client-1","hourlyRate":120}}
{"operation":"set_client_rate","arguments":{"clientId":"client-1","clearRate":true}}
```

They answer `{"result":{"client":{"id":"client-1","name":"Juniper Lantern",…,"hourlyRate":100,…},"changes":{"hourlyRate":{"old":null,"new":100}}}}`, then `"changes":{"hourlyRate":{"old":100,"new":120}}`, then `"hourlyRate":null` with `"changes":{"hourlyRate":{"old":120,"new":null}}`, and the cleared client stores no rate property at all, so `get_client` reports `"hourlyRate":null` and the client is unpriced again.

The engagement pair is the same, and its detail carries the pricing fallback: with `client-1` at 120, `set_engagement_rate({engagementId:"engagement-1",hourlyRate:80})` answers `"hourlyRate":80,"applicableRate":80,"rateSource":"engagement"` with `"changes":{"hourlyRate":{"old":null,"new":80}}`, and `set_engagement_rate({engagementId:"engagement-1",clearRate:true})` answers `"hourlyRate":null,"applicableRate":120,"rateSource":"client"` with `"changes":{"hourlyRate":{"old":80,"new":null}}` — removing the override leaves new entries on the client's price, or unpriced with `"applicableRate":null,"rateSource":null` when the client has none. A zero override reads `"hourlyRate":0,"applicableRate":0,"rateSource":"engagement"`, and an own price equal to the client's still reports `"rateSource":"engagement"`. `set_client_rate({clientId:"client-1",clearRate:true})` leaves the client unpriced rather than falling back to anything.

A supplied price follows the workspace's Time settings, the same bounds the web forms use: it must fall between the configured `lowest_hourly_rate` and `highest_hourly_rate` inclusively — defaults $0.00 and $10,000.00, an absolute ceiling of $10,000.00 — with explicit zero always permitted below a positive minimum, and an unchanged historical own price still accepted. With Time settings at 50 and 150, `set_client_rate({clientId:"client-1",hourlyRate:49.99})` and `set_engagement_rate({engagementId:"engagement-1",hourlyRate:150.01})` each answer 400 (MCP `isError: true`) with `Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.`; a negative or sub-cent price answers `Hourly rate ($) must be a nonnegative dollar amount with at most two decimal places` for a client and `Hourly rate ($, optional) must be a nonnegative dollar amount with at most two decimal places` for an engagement. A missing or effectively archived target answers 404 with `Unknown client <clientId>.` or `Unknown engagement <engagementId>.` — including an engagement hidden by an archived client — and every refusal leaves the committed document, the ledger and the activity journal byte-for-byte unchanged.

Only future entries use the new terms. With `client-1` at 120, confirmed billable hours under `engagement-1` with the rate omitted cost $120.00 on `2026-12-21`, $80.00 on `2026-12-22` after the 80 override, and $120.00 again on `2026-12-23` after the override is cleared; `list_time_entries` still shows each recorded rate and amount as 120, 80 and 120 in date order. Previously recorded entries keep their inherited or explicit rates, `roundingRule`, hours, amounts, invoice numbers and sources, so a manual entry that inherited a price, an invoiced entry and every older hour stay as they were however the hierarchy's own prices are later changed.

A meeting titled `Pilot review`, dated `2026-12-22`, under `project-1` with the notes `Keep agenda. Send draft.` and one attached transcript answers a notes replacement with `{"result":{"meeting":{"id":"meeting-1",…,"notes":"Keep agenda. Send final copy.","scope":{…}},"changes":{"notes":{"old":"Keep agenda. Send draft.","new":"Keep agenda. Send final copy."}}}}`, and `/meetings/meeting-1` then shows the new text in Notes while the title, date, placement and transcript source stay as stored. A work item titled `Pick a date`, kind `question`, state `open`, context `Ask Rowan` under `project-1` refuses `{itemId:"item-1", title:"   "}` with `Title is required` and leaves the record, bytes and activity unchanged; retrying with `title:"Choose launch day"` answers `{"result":{"item":{"id":"item-1",…,"title":"Choose launch day","kind":"question","state":"open","context":"Ask Rowan","projectId":"project-1",…},"changes":{"title":{"old":"Pick a date","new":"Choose launch day"}}}}`, and `/items/item-1` shows the new heading with the kind, state, context and placement retained. Under archived `project-1`, `patch_meeting` answers an MCP tool error `Unknown meeting meeting-1.`, and an absent `item-99` answers `Unknown work item item-99.`, both leaving the committed document and activity unchanged.

`attach_transcript({meetingId, text})` is an asynchronous write and takes only those two required strings: the meeting id from `get_meeting`-style lookups such as `get_engagement`, `get_project` or `create_meeting`, and the transcript text read literally — a path-like string is stored as text, and no filename, file or meeting edit is accepted. The text is measured as UTF-8 and must be at most 10,485,760 bytes inclusive; the surrounding JSON envelope, including its escapes, does not count against that allowance, so a JSON body may be larger than the ordinary 16 KiB limit for this one operation and no other. A synthetic call:

```json
{"operation":"attach_transcript","arguments":{"meetingId":"meeting-1","text":"Ada: Cobaltfinch approved.\n\nSam: noted."}}
```

It returns one text block containing `{"meetingId":"meeting-1","outcome":"attached"}`, where `outcome` is `attached` (the meeting's first transcript), `reused` (the exact original is already stored, or canonical content the engagement already holds) or `new_source` (a distinct original added to the same meeting), and `meetingId` is the actual committed meeting id — which names another meeting when canonical reuse points at one. The meeting keeps its title, date, notes and placement. Oversized pasted text answers 413 with `The original content is <n> bytes; it must be at most 10485760 bytes. Nothing was truncated.`; a missing or effectively archived meeting answers 404 with `Unknown meeting <meetingId>.`; lone surrogates and different content aimed at a meeting that already holds a transcript answer 400 naming the refusal. Word (`.docx`) and PDF uploads are available only on the web import pages, never through this tool.

The three time-entry operations share the store's own validation, placement, pricing and time query:

- `create_time_entry({date, minutes, kind, description})` takes the usual optional placement — `clientId`, `engagementId` or `projectId`, at least one, with the same sole-visible-engagement rule — a real `YYYY-MM-DD` `date`, a positive whole `minutes`, a `kind` of `meeting`, `build`, `prep`, `research` or `admin`, and a required single-line `description` (blank allowed on a draft, nonblank on a confirmed entry), plus optional `type` (`billable`, the default, or `bd`, `learning`, `admin_time`), numeric `rate` (a dollar override with at most two decimals; zero is kept, and an omitted rate inherits the engagement's current rate first, then the owning client's rate when the engagement has none, remaining unpriced when neither exists, always under the engagement's rounding rule) and `state` (`draft`, the default, or `confirmed`). The source is always `assistant` and the entry starts with no invoice number. It returns `{ timeEntry }` with the committed record, its calculated `hours` and `amount` and its named scope.
- `update_time_entry({timeEntryId})` needs at least one editable field — `date`, `minutes`, `kind`, `type`, `description`, `rate` or `state` — and keeps every omitted one as stored. Placement, source, the copied rounding rule, the invoice number and the calculated values are refused with `Unknown argument: <field>.`, an empty edit answers 400 with `time entry edit must supply at least one field`, a missing or effectively archived entry answers 404 with `Unknown time entry <timeEntryId>.`, and an invoiced entry answers 400 with `An invoiced time entry cannot be edited`.
- `list_time_entries` takes the shared query's exact optional filters — `clientId`, `engagementId` and `projectId` (an omitted or empty string leaves that level unrestricted), inclusive `from` and `to` calendar bounds, `type`, `state` and `unbilledOnly` — and returns `{ entries, byClient, totals }` in ascending date and time-id order. An impossible date or a `from` after `to` answers 400 with the query's own wording. With `unbilledOnly: true` only uninvoiced entries stay in `entries` while `byClient` and `totals` count the confirmed matches alone, so drafts are listed without being aggregated as invoiceable work.

The workspace stopwatch is the same session the web timer controls use, exposed through five operations that return `{ timer }` — or `{ timer: null }` when no session is open — and share one projection: the placement ids, the named scope (client, engagement and project, the project null for projectless work), the canonical UTC `startedAt`, `kind`, `note`, the accumulated closed `pausedMs`, the `paused` flag and the floored `elapsedMinutes`. The private pause history and the open pause instant stay inside the store and are never returned.

- `start_timer({})` takes the usual optional placement — `clientId`, `engagementId` or `projectId`, at least one, with the sole-visible-engagement rule for a bare `clientId` — plus optional `kind` (`meeting`, `build`, `prep`, `research` or `admin`, defaulting to `research`) and optional single-line `note`, trimmed and empty when omitted. A session that is already running or paused is **replaced atomically**: the previous session is stopped and saved as a timer draft first, so it stays visible through `list_time_entries`, and a refused start leaves the previous session and counters untouched.
- `pause_timer({})` opens a pause interval at the store's commit instant and returns the session with `paused: true`; `resume_timer({})` closes it and returns `paused: false` with the closed pause added to `pausedMs`. A pause on an absent or already paused session, and a resume on an absent or unpaused one, answer 400 with a readable reason.
- `get_running_timer({})` is a synchronous read that takes no queue turn and writes nothing; it observes whatever the previous commit published, so a start, pause or resume is immediately visible to the next read.
- `stop_timer({})` clears the session and appends one billable timer draft, returning `{ timeEntry }` with the store's calculated `hours` and `amount`, the canonical `startedAt` and `endedAt`, its named scope and the `over12Hours` review flag. Optional `description` is trimmed single-line text; an omitted or blank value falls back to the session note, then to empty text. Optional `endedAt` is an ISO date and time with an explicit `Z` or numeric offset — for example `2026-12-21T09:45:00Z` or `2026-12-21T11:45:00+02:00` — validated as a real instant and normalized to canonical UTC; it may not precede the session start or fall after the current instant, and a missing timezone, an impossible date, an invalid time or an out-of-range offset is refused with a readable 400. Omit it to use the commit instant. A stop before any session answers 400 `There is no running timer to stop`.

The elapsed minutes, the transition instants and the saved minutes all come from the same injected clock the store stamps its commits with, so no operation computes its own answer from a second clock reading. A short synthetic session starts from a fresh workspace: the stopwatch is idle and the first available time-entry id is `time-1`. That workspace holds one client, North (`client-1`), with two engagements — Build (`engagement-1`), which contains the project Launch (`project-1`), and Support (`engagement-2`) — both billed at $100 per hour with nearest-quarter-hour rounding. The injected clock supplies the six request instants below, all on 2026-12-21 UTC: 09:00, 09:12, 09:12, 09:22, 09:25 and 10:00.

```json
{"operation":"start_timer","arguments":{"projectId":"project-1","kind":"research","note":"Read the brief"}}
{"operation":"get_running_timer","arguments":{}}
{"operation":"pause_timer","arguments":{}}
{"operation":"resume_timer","arguments":{}}
{"operation":"start_timer","arguments":{"engagementId":"engagement-2","kind":"build"}}
{"operation":"stop_timer","arguments":{"description":"Build layout","endedAt":"2026-12-21T09:45:00Z"}}
```

Started at 09:00 the first call answers `{"result":{"timer":{"clientId":"client-1","engagementId":"engagement-1","projectId":"project-1","scope":{…},"startedAt":"2026-12-21T09:00:00.000Z","kind":"research","note":"Read the brief","pausedMs":0,"paused":false,"elapsedMinutes":0}}}`; read at 09:12 it reports 12 elapsed minutes, the pause at 09:12 opens a pause interval, and the resume at 09:22 closes it with `pausedMs: 600000` — the 600000 paused milliseconds between those two calls. At 09:25 the `start_timer` for `engagement-2` with `kind` `build` replaces the running session atomically: the replaced research session is stopped and saved as the timer draft `time-1` after 15 active minutes — the 12 minutes worked before the pause plus the 3 worked after it — while the new build session, which names no project, reports `elapsedMinutes: 0` and `pausedMs: 0`. The stop at 10:00 with description `Build layout` and the explicit 09:45 UTC `endedAt` then answers `{"result":{"timeEntry":{"id":"time-2","minutes":20,"hours":0.25,"amount":25,"endedAt":"2026-12-21T09:45:00.000Z","over12Hours":false,…}}}`: the build session worked 20 minutes from 09:25 to 09:45, which nearest-quarter-hour rounding bills as 15 billed minutes — 0.25 hours at $100 per hour, $25; the next `get_running_timer` answers `{"result":{"timer":null}}`.

The two task-note operations expose the task's stored dated log, the same log the web task page shows, and take only their required nonblank strings:

- `add_task_note({taskId, text})` appends one note to a visible task and returns `{ taskId, note }`, for example `{"taskId":"task-1","note":{"text":"Sent","at":"2026-12-20T14:35:00.000Z"}}`. The `text` is plain text kept literally — surrounding whitespace, line breaks and path-like strings are stored exactly as supplied — and a blank text answers 400 with `Argument text must not be blank.`. The `at` timestamp is server-owned: it is the commit instant in canonical UTC, and a caller-supplied `at` is refused with `Unknown argument: at.`. The note is prepended to the log, every addition records one edit activity event, and the task's title, status, placement and other fields stay as stored.
- `list_task_notes({taskId})` reads one visible task's complete log and returns `{ taskId, notes }` whose `notes` is the stored newest-first list of `{ text, at }` objects, example `{"taskId":"task-1","notes":[{"text":"Sent","at":"2026-12-20T14:35:00.000Z"},{"text":"Drafted","at":"2026-12-20T10:15:00.000Z"}]}`. A task with no recorded notes answers `{"taskId":"task-2","notes":[]}`. The read takes no queue turn and leaves the workspace bytes and activity journal unchanged.

Supply the exact stored `taskId` from `list_open_tasks`, `get_engagement`, `get_project` or `create_task`. A missing or effectively archived task — archived directly or through an archived client, engagement or project — answers 404 (MCP `isError: true`) with `Unknown task <taskId>.`, and visible done tasks remain eligible for both operations. Note editing and deletion are not offered.

There is no tool for deleting, archiving, unarchiving, raw HTTP, documents or task-note editing or deletion, and no operation can move a record between parents, change an archive flag, rewrite an attachment, edit a ledger entry already invoiced or reach a stored historical entry's billing basis. `patch_task`, `patch_work_item` and `patch_meeting` edit one work record's own fields and its project link within the stored engagement, and `set_client_rate` and `set_engagement_rate` edit one hierarchy record's own hourly rate alone; a client's or engagement's name, profile text, background, objectives, status, rounding rule and parent links, and a project's rates, remain editable only on the web app's forms. The catalogue therefore has no tool for editing hierarchy names, objectives, statuses, rounding rules, project terms or archive flags.

If the web app is not running on the configured port, calls fail with the readable error `Cannot reach client-ops at http://127.0.0.1:3000. Start the web app and try again.` (with the port you configured). Tool discovery and the session itself still work, so a stopped web app is recognised by that message: start `node dist/index.js --port <P>` on the remote host and try the same tool again rather than reconnecting Claude Desktop.

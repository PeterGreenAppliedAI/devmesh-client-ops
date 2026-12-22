# Release contract: PeterGreenAppliedAI/devmesh-client-ops

## Release

- **Target stage:** mvp
- **Risk profile:** One consultant depends on the workspace for daily client operations. Failure can expose confidential client records and transcripts, lose commitments, or cause missed deadlines and incorrect billing.

## Core workflows

| ID | Workflow | Mandatory steps | Business outcome | Surfaces | Test | Break |
|---|---|---|---|---|---|---|
| W1 | Set up a client workspace | Create a client profile, add engagements and projects, record work and meetings, restart and reopen the workspace | The client overview retains the profile, correctly scoped work, counts and meeting histories across restart | web | `test/workspace.integration.test.ts` | none yet |
| W2 | Add work in the right engagement | Open Add task, Add work item or Add meeting, choose the engagement, submit the form and follow the redirect | Each submission creates exactly one record under the selected client and engagement, and opens its detail page | web | `test/create-start-pages.test.ts` | none yet |
| W3 | Review upcoming deadlines | Open Due, filter by owner and client, inspect Overdue and Due soon, clear the filters | The matching tasks appear under the correct date groups with their stored deadlines and links, and clearing filters restores the full list | web | `test/due-pages.test.ts` | none yet |
| W4 | Manage daily work from Home and Kanban | Review the task agenda, open a board, move a task to Waiting and then Done, restart | The task retains its other fields, leaves the attention area when done, and both movements remain in Recent activity after restart | web | `test/daily-operations.integration.test.ts` | none yet |
| W5 | Reopen finished work | Open a project board, enable Show done, find a finished task and move it into an active lane | The task returns to active work and the board's finished and active counts reflect the move | web | `test/scoped-board-history.test.ts` | none yet |
| W6 | Archive and restore work | Confirm Archive on a task, find it in Archived, open its detail and select Restore | The task appears once in Archived and returns to the active list after restoration | web | `test/archive-ui.test.ts` | none yet |
| W7 | Build and retain the transcript library | Import pasted text, TXT, Markdown, DOCX and PDF, attach a transcript to an existing meeting, repeat an import, read sources and reopen after restart | Engagement-scoped reuse preserves meeting details, distinct originals remain accessible, and original bytes, extracted text and passages survive restart | web | `test/transcript-library.integration.test.ts` | none yet |
| W8 | Find records and transcript passages | Submit a literal search, inspect grouped results and follow a passage link | Search excludes archived records, reports matching totals and opens the exact matching passage on its reader page | web | `test/search-pages.test.ts` | none yet |
| W9 | Log time manually | Select the client and engagement, enter minutes, description and rate, save a draft or confirm the entry | The stored entry retains its minutes, rate and chosen state, and a rate override leaves the engagement rate unchanged | web | `test/time-entry-pages.test.ts` | none yet |
| W10 | Turn timed work into billable time | Start a project timer, pause, resume, stop, review the draft, confirm it and preview the invoice memo | Paused time is excluded, the confirmed entry appears under the correct client's unbilled work, and the memo includes its rounded hours | web | `test/time-pages.test.ts` | none yet |
| W11 | Review and mark an invoice memo | Enter the period and suffix, preview entries and subtotals, refresh a stale review, mark the reviewed entries invoiced and clear one invoice number | A stale review cannot mark entries, the fresh review locks the billed entries under the full invoice number, and clearing affects only the selected entry | web | `test/time-invoice-pages.test.ts` | none yet |
| W12 | Manage client work through the assistant | Discover the catalogue, create a task, work item and meeting, look up their project, search and list tasks, complete the task and close the item | The 30 advertised tools operate on the web application's committed records, completed tasks leave open and due lists, and unsupported archival is refused | MCP, API | `test/mcp.integration.test.ts` | none yet |
| W13 | Record dated task notes | Add a note to a visible task, retrieve its log and attempt a blank note | Notes retain their literal text and server timestamps in newest-first order, each addition records one edit, and a blank note changes nothing | MCP, API | `test/ops-task-notes.test.ts` | none yet |
| W14 | Manage time through the assistant | Create a time entry, confirm it with a rate, query unbilled work and attempt to edit an invoiced entry | The assistant entry has the correct calculated hours and amount, confirmed work contributes to totals, and an invoiced entry remains locked | MCP, API | `test/ops-time.test.ts` | none yet |
| W15 | Mark an invoice batch through the assistant | Build a memo, submit a batch containing a draft, confirm the draft, stamp both entries and clear one | Preview writes nothing, a refused batch leaves all entries unchanged, and clearing returns only the selected entry to unbilled work | MCP, API | `test/ops-time-invoice.test.ts` | none yet |
| W16 | Replace a running stopwatch session | Start, pause and resume a timer, start another engagement's timer, stop it with an explicit end time | Replacement saves the first session's active minutes as a draft, and stopping saves the second session with its own placement, duration and calculated amount | MCP, API | `test/ops-timer.test.ts` | none yet |

## Core screens

| Screen | Path | Widths | Themes |
|---|---|---|---|
| Home | `/` | 390, 1366 | light, dark |
| Search | `/search` | 390, 1366 | light, dark |
| Due | `/due` | 390, 1366 | light, dark |
| Clients | `/clients` | 390, 1366 | light, dark |
| Add client | `/clients/new` | 390, 1366 | light, dark |
| Client detail | `/clients/client-1` | 390, 1366 | light, dark |
| Engagement detail | `/engagements/engagement-1` | 390, 1366 | light, dark |
| Project detail | `/projects/project-1` | 390, 1366 | light, dark |
| Tasks | `/tasks` | 390, 1366 | light, dark |
| Kanban | `/kanban` | 390, 1366 | light, dark |
| Project board | `/projects/project-1/kanban` | 390, 1366 | light, dark |
| Add task | `/new/task` | 390, 1366 | light, dark |
| Task detail | `/tasks/task-1` | 390, 1366 | light, dark |
| Work items | `/items` | 390, 1366 | light, dark |
| Add work item | `/new/work-item` | 390, 1366 | light, dark |
| Work item detail | `/items/item-1` | 390, 1366 | light, dark |
| Meetings | `/meetings` | 390, 1366 | light, dark |
| Add meeting | `/new/meeting` | 390, 1366 | light, dark |
| Meeting detail | `/meetings/meeting-1` | 390, 1366 | light, dark |
| Import transcript | `/engagements/engagement-1/transcripts/import` | 390, 1366 | light, dark |
| Attach transcript | `/meetings/meeting-1/transcripts/import` | 390, 1366 | light, dark |
| Transcript passages | `/meetings/:id/transcripts/:transcriptId/sources/:sourceId/passages` | 390, 1366 | light, dark |
| Time | `/time` | 390, 1366 | light, dark |
| Log time | `/new/time-entry` | 390, 1366 | light, dark |
| Review time entry | `/time/time-1` | 390, 1366 | light, dark |
| Time settings | `/time/settings` | 390, 1366 | light, dark |
| Invoice memo | `/time/invoice-memo` | 390, 1366 | light, dark |
| Archived | `/archived` | 390, 1366 | light, dark |

## Boundary paths

- `ARCHITECTURE.md`: The specification owns the dependency rules. Changes affect the permitted relationships between application modules.
- `src/model.ts`, `src/store.ts`: Record validation, schema version 7, legacy workspace compatibility, serialized mutations and durable saves determine whether existing business records remain intact.
- `src/workspace-lock.ts`: Exclusive ownership of the canonical workspace directory prevents concurrent writers.
- `src/transcript-store.ts`, `src/transcript-files.ts`: Engagement-scoped deduplication, immutable originals and verification before metadata commits protect transcript integrity.
- `src/transcript.ts`, `src/transcript-import.ts`, `src/transcript-multipart.ts`, `src/docx-zip.ts`, `src/transcript-docx.ts`, `src/transcript-pdf.ts`: Accepted content, upload limits, document preflight and parser isolation determine how untrusted submissions are handled.
- `src/server.ts`, `src/html.ts`: Loopback binding, Host and Origin validation, method and body restrictions, response security headers and HTML escaping protect workspace data.
- `src/archive.ts`, `src/ops-placement.ts`: Effective archive visibility and parent resolution determine which records operations may access and where new work belongs.
- `src/ops-api.ts`, `src/ops-tools.ts`, `src/ops-lookups.ts`, `src/ops-queries.ts`, `src/ops-writes.ts`, `src/ops-time.ts`: The public `POST /api/ops` contract, closed tool schemas, accepted arguments and resulting mutations affect assistant integrations.
- `src/mcp.ts`: The stdio protocol, fixed loopback destination and separation from workspace ownership determine the bridge's access to client operations.
- `src/time-math.ts`, `src/timer-math.ts`, `src/time-entries.ts`, `src/time-queries.ts`, `src/invoice-memo.ts`: Duration, rounding, pricing, invoice eligibility and totals affect what the consultant bills.
- `src/index.ts`: Application startup, data-directory selection, listener lifecycle and shutdown determine where the workspace runs and stores data.
- `package.json`, `package-lock.json`: Runtime requirements, dependency versions and installation changes affect the service, document parsers, MCP bridge and browser tests.
- `tsconfig.json`, `tsconfig.build.json`: Compiler settings determine type checking and the executable build.
- `.github/workflows/ci.yml`, `scripts/run-tests.mjs`, `scripts/verify-installed.mjs`: Changes affect the reviewed pull-request checks, dependency verification and test execution.
- `docs/UI_STANDARD.md`, `design/mockup-2026-12-05/`: The owner-approved MVP design, accessibility requirements and review references govern human-facing changes.
- `.gitignore`: Exclusions help keep local workspace data, credentials and business records outside the repository.

## Always required

The safety floor (stored data lost or corrupted, or data exposed to someone the product doesn't allow, through a reachable path) blocks; security requirements and architecture boundaries hold.

- Keep client data, transcripts, credentials and business records out of the repository. Use synthetic review data.
- Preserve exclusive workspace ownership, committed data across restart, recovery from failed saves and refusal of invalid stored data without overwriting it.
- Retain loopback-only HTTP access, matching Host and Origin checks, bounded request bodies, escaped output and the closed operations catalogue.
- Keep storage independent of pages and HTTP, the model dependency-free, direct filesystem access confined to its designated modules, and document parsers behind their adapters.
- At 390 and 1366 pixels in light and dark themes, every core screen can be read and used, including by keyboard: no text or control is hidden, cut off, unreadable or impossible to reach. Other visual flaws are recorded and don't block the release.
- Pass the pull-request CI matrix on Ubuntu with Node 22 and 24, including dependency verification, the full test suite with Chromium, build and typecheck.

## Deferred

- Static design previews and illustrative controls under `design/` remain review references. The running application supplies the actual routes and behaviour.
- The README excludes deletion, archiving, restoration, generic editing, raw HTTP and document-upload tools from the MCP catalogue. Word and PDF imports remain web operations.
- Task-note editing and deletion are outside the documented note operations.
- No further release deferrals are established by the repository.

## Questions for the owner

1. Which proposed workflows W1–W16 should be kept, edited or removed from the core release contract?
2. Does the MVP stage adopted in `docs/UI_STANDARD.md` remain the intended release target for the current application?
3. Which proposed screens should be core, and which synthetic workspace should supply their record IDs, transcript passages and populated billing states?
4. The README describes a task-note log on the web task page, and `design/goal-855/` illustrates it. The implementation and tests establish the stored log and assistant operations, but no corresponding web note controls were found. Is the web log required for this release?
5. Is an end-to-end Claude Desktop connection over SSH required for acceptance, or is the repository's local MCP stdio integration coverage sufficient?
6. Which proposed workflows require deliberate break patches before approval? No repository patch files were found.
7. Are there additional release requirements or deferrals in approved product specification `product-443aeadff55e`, revision 2, whose full text is absent from the checkout?

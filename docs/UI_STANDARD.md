# devmesh-client-ops UI standard

Adopted for the MVP by the owner (DevMesh Factory decision 9, 25 Nov 2026: "Approve draft for MVP"), used as it stands and refined from real use. Every human-facing contract's Style section cites these rules by id, and every style finding cites one.

**Who it's for:** one consultant running their client work day to day. It's a work tool used often, for minutes at a time, on a laptop and sometimes a phone. Calm, dense enough to be useful, and quick to act from.

## Look and feel
- **UI-1 A real visual system, never browser defaults.** All colour, type, spacing, radii and the one shadow come from a small set of CSS custom properties defined once on `:root` in the one `UI_STYLE` string both document shells emit (tokens). No component uses a literal colour, font, size or spacing value.
- **UI-2 Palette (light / dark):**
  - the palette is the approved mockup's (`design/mockup-2026-12-05`): the ground is cool off-white `#F5F6FA` / `#101521`, surfaces are `#FFFFFF` / `#1B2131` and the muted surface (the inset) is `#EEF0F6` / `#283144`;
  - text is `#192239` / `#F1F2FA` and muted text `#59647A` / `#B0B9CC`;
  - one indigo accent `#4559CE` / `#B1BCFF` for primary actions, with `on-accent` `#FFFFFF` / `#101521`; the link takes the accent, a visited link `#664697` / `#DAC2FF`; the navigation rail is `#172034` / `#101626` with navigation text `#C9D1E1` and white for the current item;
  - the focus ring is `#3B4FD0` / `#FFD479`, and the desktop navigation rail rebinds `--focus` on `.sidebar` to the mockup's `#91A8FF` because the light ring does not clear 3:1 on navy; the shared 3 px outline with its 2 px offset is unchanged; borders and control borders are `#767F96` / `#8B94A8`; the decorative divider is `#DFE2EB` / `#364056`;
  - semantic colours only for status — danger, warning, success, info — each keeping its existing bg/text/line triple in both themes, with the neutral badge pair on `surface-muted`/`text`/`border`.
  - No gradients. The decorative divider separates things; it never carries text or a state.
- **UI-3 Type:**
  - a 16px base on a 100% root with the fixed scale 13 / 14 / 16 / 20 / 24 / 32 px in rem;
  - the body, controls, headings and the wordmark take the one local `Inter` stack, followed by `-apple-system`, `BlinkMacSystemFont`, `'Segoe UI'`, `Roboto`, `Arial`, `sans-serif`; no font is fetched;
  - weights are 400 / 600 / 700; body leading 1.5, heading leading 1.2, heading tracking −0.025em;
  - the phone h1 is 28px at 560px and narrower, the laptop h1 32px;
  - dates and counts use tabular numerals;
  - headings set off by size and weight, never by colour alone;
  - line length near 70 characters for prose only (`70ch`), never for a collection.
- **UI-4 Spacing:** one 4px-based scale of 0 / 4 / 8 / 12 / 16 / 24 / 32 / 48 px, and generous whitespace between sections. Nothing touches the edge of its container. Controls take 8px corners, panels 12px, badges the mockup's 5px corners (`--radius-badge`, with `--radius-pill` kept as a compatible alias).
- **UI-5 Light and dark:** both themes from the same tokens, following `prefers-color-scheme` and setting the native `color-scheme`. Dark overrides colours and the masthead shadow only, never a layout declaration. Contrast meets WCAG 2.2 AA in both.

## Layout and navigation
- **UI-6 App frame:**
  - a top header bar with the product wordmark and a global "New…" action;
  - a left sidebar on desktop, styled as navigation, with the current page clearly marked;
  - a compact menu on phones.
  - Breadcrumbs stay.
- **UI-7 Primary navigation** includes Home, Search, Due, Clients, **Tasks**, **Work items**, Meetings, Kanban and Archived. Work is reachable directly, not only by drilling into a client.
- **UI-8 Record pages are broken up, never one long scroll:**
  - one h1 per record page, then a summary panel first: name, status, the key facts and one trailing Edit action;
  - linked ancestry in the Location breadcrumb;
  - then the detail in clearly separated 2:1 panels that stack in DOM order on a phone. For a client: Profile/Engagements and Work/Meetings, then management.
- **UI-9 Lists of many things are tables or compact rows,** with columns for what you scan for: title, status, owner, due date, client. They are sortable where it helps. Cards are for grouping, not for every row.

### The five target layouts
These are the composition targets for the desktop (1366 px) and phone (390 px) frames. This part ships the shared visual system; the page compositions themselves arrive in later parts of goal #133.
- **Home** uses a 2:1 attention/activity-and-engagements grid, stacking in reading order on a phone. It shows five recent events and discloses earlier events.
- **Kanban** has one scope picker and one scoped Add above four counted lanes, two lanes at 1000px and narrower and one at 560px and narrower, with movement and ancestry in the Task options.
- **Client** has a full-width summary with a trailing Edit, then Profile/Engagements and Work/Meetings in pairs, stacking in that order before management.
- **Tasks** uses one five-column semantic table (title, status, owner, due date, client), reflowing at 560px and narrower into divided rows ordered title, status/due date, owner/client, with phone labels, a wrapping strip of three sort links and a named focusable region that fits without sideways scrolling. Three guarantees hold in both presentations and are not traded for the reflow: the title, date and client sort links stay visible in every width, the active sort link carries `aria-sort` on its column header (never a second competing value), and every cell keeps its association with its column header. The table's region is the focusable, named one described in UI-16. This is the only responsive exception to the table rule; every other wide table retains local scrolling.
- **A record** has one h1, summary facts and a trailing Edit, linked ancestry in Location, and 2:1 detail panels that stack in DOM order.

## Components
- **UI-24 Links.** Link decoration is one decision made where the anchor is rendered, never by a selector's position. The renderer marks a structural link with the single class `ui-link`: a navigation destination (primary nav in both copies, client shortcuts, the New menu, a board's scope picker, the transcript pager, the plain Home/Cancel pairs on create, edit and import pages and a board's `Home · All work` pair), the Location breadcrumb, the wordmark, a record title, a table title or sort link, and an action. A record title is the title of a Home or activity row (inside `.target`), a Due row's Task field value, a Search result title or source, a hierarchy and work-list title, a meeting and archive row title, a Kanban card title inside `.card-title` and a workspace table cell title. An anchor the renderer did not mark is prose and stays underlined at rest: a paragraph reference, an explanatory archive link, a hierarchy row's parent link and a row's ancestry links, even where they point at the same record a marked title points at. Because the class travels with the anchor, moving or nesting it never changes the result, and no rule names a first child, a row descendant, a navigation container, a header or a URL pattern. A marked link carries no resting underline and takes one on hover and on keyboard focus. The hover/focus underline rule itself excludes every action variant — `.ui-link:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger))` — so an action anchor that also carries the structural class keeps its own hover fill (UI-10) and the shared 3px focus outline with a 2px offset, and never acquires prose underlining in any state. Every other link stays underlined at rest, on hover and on focus. A standalone link wraps as its own inline-block target of at least 24×24 px. There is one anchor renderer: `link(path, label, fixedClass?)` in `src/html.ts`, re-exported unchanged from `src/work-pages.ts` and reached through `titleLink` for a record title. It escapes the href as an attribute and the label as text; `uiLink` and every structural call pass the one class, while a two-argument call stays the classless prose link. The class is chosen at the caller that renders the anchor, never inferred from the page, so a standalone record-name field such as the client page's `Board` fact or a task's labelled `Client` and `Engagement` fields is marked where it is written, exactly as the equivalent meeting fields are. An action anchor is rendered by `actionLink(fixedClass, href, label)`, which passes the caller's complete class string — the variant class, and `ui-link` when the caller wants the structural treatment — to that same one renderer, so the helper appends no class of its own; no action rule clears a decoration, so `ui-link` alone is the resting exemption. A list's leading Add action and a create-picker choice go through `secondaryLink(href, label, structural)` / `secondaryAction(href, label, structural)`, whose required third argument is the caller's own decision: `true` adds `ui-link` beside `action-secondary` and `false` leaves the plain outlined action, so the class is never the helper's guess. No helper in the shared module defaults that decision, and `test/grouped-form-style.test.ts` holds both the signature and the set of anchors that may keep direct markup. An anchor that needs an extra attribute — `rel` on the pager, `aria-current` on a current navigation item — or richer content, such as a dated meeting link carrying a `time` element, keeps its direct markup and puts the same class on it. The pager itself is a wrapping flex row with a `--space-2` gap between its children, so Previous, the page count, the row range and Next are separated without changing the measured pager markup.
- **UI-25 Panels and rows.** A panel (`.summary`) is a solid `--surface` with a 1px `--divider` boundary, 12px `--radius-panel` corners and 16px padding; no panel states a shadow. A collection is flat: compact rows (`.row`, `.due-row`) are separated by a bottom `--divider` rule, never a card, and may run past the prose measure.
- **UI-26 Tables.** A collection table has a muted `--surface-muted` header fill with semibold `--muted` labels, aligned, wrapping cells and tabular numerals in every date and figure. A short column heading keeps its label on one line; the table's own named, focusable `.table-scroll` accommodates any extra width, and a record title inside a cell still wraps anywhere.
- **UI-27 Badges.** A status badge takes the mockup's 5px corners (`--radius-badge`, with `--radius-pill` kept as a compatible alias) and carries a readable word in its semantic bg/text/line triple; an unknown status takes the neutral pair (`--surface-muted`/`--text`/`--border`). Status is never colour alone.
- **UI-28 Forms in place.** Labels sit above their controls and are semibold; inputs, selects and textareas are surface-filled with the surface/text pair, a `--control-border` boundary and 8px `--radius-control` corners; a group is a bounded `fieldset` with a visible `legend` and the same corners; a field error sits under its control, linked by `aria-describedby`, with the summary alert before the fields; the principal submit is the one filled primary action.
- **UI-29 Dates and counts.** Dates read as `Tue 25 Nov` in a `time` element and counts read as number-first sentences; both use tabular numerals, which the body inherits so an ordinary tally in a paragraph or a list lines up like a table cell.

## Actions
- **UI-10 Actions are buttons; navigation is links.**
  - Anything that creates, edits, archives or saves is a button.
  - A link only takes you somewhere.
  - Every action shares one font, semibold weight, 8px radius, alignment, padding and wrapping rule, so a link form and a button form of the same variant resolve to the same box. Those common declarations live in one emitted `button,.action-primary,.action-secondary,.action-danger` rule; each variant rule carries only its own colours, its border, its margin and its target minimum, and no variant repeats the shared typography, alignment or padding.
  - Three variants: primary is solid accent/on-accent, default and secondary are surface/text with a 1px control border, danger is the danger pair behind a closed confirmation.
  - Each variant states its resting, visited, hover and keyboard-focus treatment; no action acquires prose underlining or a visited colour that breaks its pair.
  - Primary (`.action-primary`, `--accent`/`--on-accent`): resting accent fill; hover a muted-surface fill with an accent label; visited keeps the on-accent label; focus takes the 3px outline. Principal create, save and import submissions only.
  - Default button and secondary (`.action-secondary`, `--surface`/`--text` with a 1px `--control-border`): resting outlined surface; hover a `--surface-muted` fill with the same text; visited keeps the text pair; focus takes the 3px outline. Add, Edit, picker, Move, filter and Restore actions.
  - Danger (`.action-danger`, `--danger-bg`/`--danger-text` behind a `--danger-line` boundary): resting danger pair; hover the inverse pair with the boundary kept; visited keeps the danger-text label; focus takes the 3px outline. Archive only, behind the existing closed confirmation.
  - Each variant owns its hover treatment: there is no shared or form-scoped hover rule that could re-point an action's fill, and a row's own action link is excluded from the row-title rules.
  - Each page body has at most one primary (filled accent) action — its principal create, save or import submission. Others are secondary (outlined).
  - A form’s submit takes the variant its presentation names. A principal create, save or import submit is primary; a correction page that is not the page’s principal write — a refused board Move, whose only write is a status change — carries `submitVariant: "secondary"` in its existing correction presentation, and `renderForm` honors it, so the refused Move resolves to the outlined secondary button while keeping its same POST target, submitted hidden fields and validation alert.
  - Primary touch actions have a 44×44 minimum; other interactive targets at least 24×24, including a link inside a compact row after its children shrink.
  - This part ships the shared visual system and the standard. The markup conversions that move a list's Add and a record's trailing Edit onto the secondary variant arrive with the owning list and record parts of goal #133; until then those anchors keep the primary class their markup already carries.
- **UI-11 Add where you look.** Every list shows its own add button at the top of that list: "Add task" on every task list, "Add meeting" on the meetings section. The governing rule is **one Add per distinct creation destination**: an area offers one secondary Add for each destination a reader can create there and never two actions for the same destination on one page — a list's Add and a section's Add to the same form are the same action, so only one of them stays.
- **UI-12 Empty states lead to the action.**
  - A standalone empty collection says what would be there, in a sentence, and offers its Add next step. Never just "None".
  - An empty dashboard group is suppressed rather than shown empty.
  - Where a whole area needs an empty result, a single compact line says so.

## Content and wording
- **UI-13 Human wording for every stored value.**
  - "In progress", not `in_progress`; "On hold", not `on_hold`.
  - Dates are readable ("Tue 25 Nov"), with overdue and due-soon marked, and read in tabular numerals.
  - Counts read as sentences or labelled figures in tabular numerals, never `open: 3 in_progress: 1`.
  - Each record fact and each attention row appears once on a page; purposeful breadcrumbs, accessible names, validation messages and activity history are not repetition and stay.
- **UI-14 Status is a badge:** a small pill label carrying a readable word, in its semantic pair, the same everywhere for the same status.
- **UI-15 Errors are plain and placed.** A field error sits under its field, in plain language ("Name is required"), and is linked to the field for screen readers. A form with errors also lists them at the top in a summary alert before the controls. Never a developer message such as `client.name must be nonblank`.
- **UI-16 No repeated labels.** A section heading and the button inside it never say the same word ("Archive" above "Archive"). Purposeful breadcrumbs, accessible names and activity history are not repetition and stay.

## Forms
- **UI-17 Forms are grouped and short:**
  - related fields grouped under a heading in a bounded fieldset with a visible legend and essential borders;
  - labels above surface-filled controls;
  - optional fields marked "optional";
  - a select or date picker where the value has a fixed set or is a date;
  - the primary button at the bottom, labelled with the action ("Save task", not "Submit");
  - prose and an ordinary form are constrained to the 70ch measure and the 32rem form measure; a collection never is.

## Accessibility and behaviour
- **UI-18 WCAG 2.2 AA:**
  - visible focus: a 3px outline with a 2px offset on links, summaries, buttons, inputs, selects, textareas and focusable table regions;
  - targets at least 24×24 CSS px (44 for primary touch actions);
  - keyboard reachable;
  - landmarks;
  - a skip link.
  - These are already in place; keep them.
- **UI-19 Works at phone and desktop widths** (390 px and 1366 px) with no horizontal page scroll and no clipped overflow. Wide tables scroll inside their own named, focusable container. A long unbroken stored value wraps.
- **UI-20 No scripts unless a contract needs one.** The app is server-rendered HTML with a strict content-security policy; keep it so. Interactivity (tabs, disclosure) uses HTML and CSS first.

## Avoid, by name
- **UI-21 Not to be used:**
  - purple-blue gradients and the generic "AI SaaS" look;
  - glassmorphism, neumorphism, glow effects;
  - hero banners;
  - emoji in headings or labels;
  - every block wrapped in a shadowed card — the masthead's `0 1px 3px` black at 8% light / 24% dark opacity is the only authored shadow, and no panel or row carries one;
  - low-contrast grey-on-grey text;
  - animation that isn't feedback;
  - decorative illustrations;
  - charts without a decision behind them.

## Sample data and screenshots
- **UI-22 Synthetic sample data only.** The review starts the app with the synthetic workspace the test fixture under `test/` seeds — overdue and due-soon tasks, each work-item kind, a meeting, an archived record and a long name — through the ordinary `openStore`/`startServer` entry points, as `test/grouped-form-style.test.ts` and `test/ui-style.test.ts` do. Never real client data.
- **UI-23 Inspect served HTML and applicable CSS, not browser captures.** At each of the four combinations — 390/light, 390/dark, 1366/light and 1366/dark — over UI-22's synthetic data, read the served document and the CSS that actually applies to it: resolve the computed font, size, weight, leading, colour, radius, padding, decoration and outline of the real h1, labels, inputs, fieldsets, submits, actions, links, rows, panels, tables, badges and focus targets. The check covers the pages the change touches: a record page, a populated list, a sortable table, a form with an error, a paragraph with an inline link and a wide table. Record what was measured and keep the measurement with the change; the factory's acceptance is this inspection rather than a screenshot.

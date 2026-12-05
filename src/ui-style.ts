/**
 * The one inline stylesheet both document shells share: the design tokens
 * (palette, type scale, weights, leading, tracking, spacing scale, radii and
 * prose measure) and the shell rules every page uses.
 *
 * The module is dependency-free: it is a string, so a page, the shell and the
 * board can all include it without importing anything else. Colours, type,
 * spacing, radii and the one shadow are authored once as custom properties on
 * `:root`; the dark theme overrides exactly the colour properties and the
 * masthead shadow once under `prefers-color-scheme: dark` (and the `:root`
 * block is repeated there only to reset `color-scheme` on the same selector),
 * and each block sets the matching native `color-scheme` so browser controls
 * follow the theme.
 *
 * The light palette is a cool off-white ground with white surfaces and one
 * teal accent. Every text pair clears WCAG AA (4.5:1), and the control and
 * focus boundaries clear 3:1 against their adjacent surfaces. The type scale
 * is 13/14/16/20/24/32 px at the default 16 px root, the phone h1 is 28 px at
 * 560 px and below, the weights are 400/600/700, and the spacing steps are
 * 0/4/8/12/16/24/32/48 px. Type and spacing are authored in rem against a
 * 100% root, so the pixels above apply at default zoom while a reader's font
 * preference still works. Controls take 8 px corners, panels 12 px and badges
 * pill corners; the one authored shadow belongs to the masthead.
 *
 * Ordinary buttons are outlined secondary actions; the filled primary
 * treatment is reserved for principal create, save and import submissions and
 * the danger treatment for destructive actions. The current navigation item
 * uses the accent, as a `:link` and as a `:visited` link, so overriding only
 * `--accent` changes it; a primary or danger action link keeps its own
 * text/background pair once visited, so history never leaves its label on a
 * background it does not contrast with.
 *
 * Link decoration is one explicit decision made in the markup, never by a
 * selector's position: an anchor the renderer marked `ui-link` — a record
 * title, a navigation or breadcrumb destination or a sort link — carries no
 * resting underline and takes one on hover and on keyboard focus.
 * Every other anchor, including a reference inside an explanatory sentence and
 * a record link beside a row's title, is an ordinary underlined prose link. The
 * class travels with the anchor, so moving or nesting it never changes the
 * result; `ui-link` is the sole resting-underline exemption in this sheet.
 * The structural hover and focus underline is itself scoped away from the
 * action variants, so an action anchor that also carries the class keeps its
 * own hover fill and focus outline and never acquires prose underlining.
 * Every action variant — the plain button and the three action classes —
 * shares one emitted typography, radius, alignment, padding and wrapping rule;
 * each variant keeps its own colours, border and target minimum.
 * Focus is a visible 3 px outline with a 2 px offset, its colour taken from
 * the `--focus` token so it stays visible in both themes.
 */
export const UI_STYLE = [
  // Tokens. The light palette is defined exactly once, here.
  ":root{color-scheme:light;--font-sans:'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;--font-heading:'Trebuchet MS',var(--font-sans);--size-xs:.8125rem;--size-sm:.875rem;--size-base:1rem;--size-md:1.25rem;--size-lg:1.5rem;--size-xl:2rem;--size-h1-phone:1.75rem;--weight-normal:400;--weight-semibold:600;--weight-bold:700;--line-height:1.5;--line-height-tight:1.2;--line-height-badge:1.4;--tracking-heading:-.025em;--space-0:0;--space-1:.25rem;--space-2:.5rem;--space-3:.75rem;--space-4:1rem;--space-6:1.5rem;--space-8:2rem;--space-12:3rem;--prose-measure:70ch;--radius-control:.5rem;--radius-panel:.75rem;--radius-pill:999px;--ground:#f4f7f5;--surface:#ffffff;--surface-muted:#e8efec;--text:#19271f;--muted:#526258;--border:#738179;--control-border:#738179;--divider:#d7e1db;--accent:#14604e;--on-accent:#ffffff;--focus:#0a6a55;--link:#14604e;--visited:#285749;--info-bg:#e6eef8;--info-text:#0b3a73;--info-line:#0b4f9c;--success-bg:#e7f4ea;--success-text:#14502b;--success-line:#1c6b3a;--warning-bg:#fff6dd;--warning-text:#5a4300;--warning-line:#8a6d00;--danger-bg:#fdeaea;--danger-text:#a40000;--danger-line:#a40000;--shadow-masthead:0 1px 3px rgba(0,0,0,.08)}",
  // The dark theme resets the native scheme and overrides the same colour
  // properties and the one shadow, once.
  "@media (prefers-color-scheme:dark){:root{color-scheme:dark;--ground:#101814;--surface:#18221c;--surface-muted:#23312a;--text:#ecf4ee;--muted:#b9c9bf;--border:#899c92;--control-border:#899c92;--divider:#35463c;--accent:#95e0c1;--on-accent:#09251b;--focus:#ffd479;--link:#95e0c1;--visited:#b3e6d4;--info-bg:#14263a;--info-text:#cfe3ff;--info-line:#6ea8ff;--success-bg:#12291c;--success-text:#b6ecc6;--success-line:#4fbf7f;--warning-bg:#2e2410;--warning-text:#ffe0a3;--warning-line:#ffd479;--danger-bg:#331414;--danger-text:#ffc7c2;--danger-line:#ff8a80;--shadow-masthead:0 1px 3px rgba(0,0,0,.24)}}",
  "*{box-sizing:border-box}",
  "html{font-size:100%;background:var(--ground)}",
  // Headings and the wordmark take the heading stack; body text, controls and
  // tables take the body stack. Both resolve through the shared tokens.
  // Dates and counts read in tabular numerals through inheritance: the body is
  // the shared ancestor of every ordinary tally a page states in a paragraph,
  // a list item, a table cell or a summary, so a figure lines up in a column
  // and never shifts as it changes.
  "body{font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-normal);line-height:var(--line-height);margin:0;color:var(--text);background:var(--ground);font-variant-numeric:tabular-nums}",
  "h1,h2,h3{font-family:var(--font-heading)}",
  // A standalone link carries its own wrapping inline-block target of at
  // least 24x24 px, so a prose or list link is as easy to hit as a button.
  "a{color:var(--link);display:inline-block;min-width:24px;min-height:24px;text-decoration:underline}",
  "a:visited{color:var(--visited)}",
  // Structural links carry no resting underline. Every such anchor is marked
  // `ui-link` where it is rendered — the wordmark, both navigation copies, the
  // client shortcuts, the New menu, the Location breadcrumb, a record title, a
  // table title, a sort link and an action — and this class is the sole resting
  // underline exemption in the sheet. It takes an underline on hover and on
  // keyboard focus, so the affordance is never lost. Because the class travels
  // with the anchor, no position, container, header or href pattern decides
  // decoration: an unmarked first anchor in a list item, a reference inside an
  // explanatory sentence beside a marked title and a paragraph link to the
  // same record all stay underlined, and moving or nesting a marked anchor
  // changes nothing.
  ".ui-link{text-decoration:none}",
  // The hover and focus underline is the structural link's feedback, and it is
  // scoped away from every action variant: an action anchor may carry the
  // structural class beside its action class, but the action keeps its own
  // hover fill and its focus outline, and never acquires prose underlining in
  // any state. `:where()` adds no specificity, so the variant rules below still
  // win over the resting declarations of this sheet.
  ".ui-link:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):hover,.ui-link:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):focus-visible{text-decoration:underline}",
  // A visible 3 px outline, 2 px off, on every interactive control and the
  // table scroller, its colour the `--focus` token in both themes and no
  // literal fallback anywhere in the component rules.
  "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".skip-link:link,.skip-link:visited{background:var(--accent);color:var(--on-accent)}",
  ".skip-link{position:absolute;left:var(--space-2);top:-3.5rem;padding:var(--space-2) var(--space-4);z-index:10;border-radius:var(--radius-control)}",
  ".skip-link:focus{top:var(--space-2)}",
  // A visually hidden but readable element: the single-item global Location
  // crumb repeats the page's own h1, so it is clipped to one pixel rather than
  // removed, and its landmark, its current item and its text stay in the
  // accessibility tree. No layout space is reserved for it and no second title
  // band is drawn.
  ".visually-hidden{position:absolute;width:1px;height:1px;margin:0;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%)}",
  // The shell is one grid with no outer gutter: the masthead spans the viewport
  // and carries its own inline padding, and the content column carries the
  // page's inline gutter, so the surface runs edge to edge and the text never
  // does. The track is one shrinking column on a phone.
  ".layout{display:grid;grid-template-areas:'masthead' 'content';grid-template-columns:minmax(0,1fr);gap:var(--space-4) var(--space-0);padding:var(--space-0)}",
  // The masthead is the one surface in the shared components that carries a
  // shadow: a 1 px drop, black at 8% light / 24% dark. No panel or row does.
  ".masthead{grid-area:masthead;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-3);background:var(--surface);box-shadow:var(--shadow-masthead);min-width:0}",
  // The product name is the wordmark: it takes the heading stack, the bold
  // weight and the shared foreground ink in both link states, so it never
  // borrows the link colour.
  ".product-name{margin:0;font-family:var(--font-heading);font-size:var(--size-md);font-weight:var(--weight-bold);letter-spacing:var(--tracking-heading);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".product-name a{color:var(--text)}",
  ".product-name a:link,.product-name a:visited{color:var(--text)}",
  ".sidebar{display:none}",
  ".content{grid-area:content;min-width:0;padding:var(--space-0) var(--space-3)}",
  // Both header disclosures are peer controls and share the one outlined
  // surface treatment; neither is filled differently from the other.
  ".phone-menu,.new-menu,.client-shortcuts-menu{margin:var(--space-0);flex:0 0 auto;min-width:0}",
  ".client-shortcuts-menu{margin-top:var(--space-2)}",
  ".phone-menu>summary,.new-menu>summary,.client-shortcuts-menu>summary{display:block;font-weight:var(--weight-semibold);font-size:var(--size-base);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);min-width:44px;min-height:44px}",
  // An open disclosure takes the remaining width of its own row and stays in
  // normal flow, so its links sit below the control and push the content that
  // follows them down rather than over it.
  ".phone-menu[open],.new-menu[open],.client-shortcuts-menu[open]{display:block;flex-basis:100%;min-width:0;max-width:100%}",
  // The primary list is a list; the client shortcuts hold block anchors directly
  // in the named navigation, so the per-client markup the frame repeats in both
  // presentations stays small enough for the passages byte budget.
  ".primary-nav,.client-shortcuts{display:block;min-width:0;margin-top:var(--space-2)}",
  ".new-menu>ul,.primary-nav ul{list-style:none;margin:var(--space-1) var(--space-0) var(--space-0);padding:var(--space-0);min-width:0}",
  ".new-menu a,.client-shortcuts a,.primary-nav a{display:block;padding:var(--space-2);border-radius:var(--radius-control);min-height:44px;min-width:44px;overflow-wrap:anywhere}",
  // Adjacent links in one navigation group are separate targets, so they take
  // a token-sized gap between them rather than running together. A wrapping
  // flex column keeps that gap while the group itself wraps its own lines on a
  // narrow screen: `min-width:0` on the items lets a long name shrink.
  ".new-menu>ul,.client-shortcuts{display:flex;flex-direction:column;flex-wrap:wrap;gap:var(--space-1);min-width:0}",
  // The inline Home/Cancel pairs on the create, edit and import pages are plain
  // links directly in a `nav`; they take the same token gap between them so
  // they never run together, and the pair reflows its own line on a phone.
  "nav:not([class]){display:flex;flex-wrap:wrap;gap:var(--space-2) var(--space-3);min-width:0}",
  // An inactive primary destination is quiet: it reads in the shared ink and
  // its `ui-link` marking already keeps it un-underlined at rest, while the
  // structural hover and focus underline still applies. The current one takes
  // the accent fill, the bold weight and the on-accent text in both link
  // states, so overriding `--accent` alone changes it.
  ".primary-nav a:link,.primary-nav a:visited{color:var(--text)}",
  ".primary-nav a[aria-current=page]{background:var(--accent);font-weight:var(--weight-bold);color:var(--on-accent)}",
  ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited{color:var(--on-accent)}",
  ".client-shortcuts a[aria-current=location]{font-weight:var(--weight-bold);border-left:3px solid var(--accent);padding-left:var(--space-2)}",
  ".location{padding:var(--space-3) 0;border-bottom:1px solid var(--divider);min-width:0}",
  ".breadcrumb ol{list-style:none;display:flex;flex-wrap:wrap;gap:var(--space-2);margin:var(--space-0);padding:var(--space-0)}",
  ".breadcrumb li{min-width:0;overflow-wrap:anywhere}",
  ".breadcrumb a{overflow-wrap:anywhere}",
  ".breadcrumb li+li::before{content:'\\203A';margin-right:var(--space-2);color:var(--muted)}",
  // Main stretches across the content box: it carries no ch or rem maximum, so
  // a table or an ordinary row can use the whole working width. The prose
  // measure is applied below to the elements that actually hold prose.
  "main{padding:var(--space-4) 0;max-width:none;min-width:0;overflow-wrap:anywhere}",
  "main.bare{max-width:none;padding:var(--space-6) var(--space-4)}",
  // A collection is not measured by its text: its rows may run past the prose
  // measure. Prose paragraphs, list items and definition values are.
  "h1{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-0) var(--space-0) var(--space-4);overflow-wrap:anywhere}",
  "h2{font-size:var(--size-lg);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-6) var(--space-0) var(--space-2)}",
  "h3{font-size:var(--size-md);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-4) var(--space-0) var(--space-2)}",
  // The prose measure is scoped to prose: a paragraph, a prose list item and a
  // definition value. A collection row, a grid or a table takes the width.
  // The 70ch measure belongs to prose alone: a body paragraph, a list item or a
  // definition value the renderer explicitly marked as prose. An ordinary row,
  // an unmarked definition value and a table take the working width.
  "p,dd.prose,li.prose,dd:is(.prose){max-width:var(--prose-measure)}",
  "p{margin:var(--space-2) var(--space-0)}",
  "small,.note{font-size:var(--size-sm);color:var(--muted)}",
  "form{max-width:32rem;min-width:0}",
  "label{display:block;margin-top:var(--space-3);font-weight:var(--weight-semibold)}",
  // A grouped form's native `fieldset` shrinks and bounds itself: a zero
  // minimum inline size lets it fit the compact form on a phone, its own
  // padding separates the group's controls from the visible token border and
  // the block-end margin keeps consecutive groups apart.
  "fieldset{min-inline-size:0;max-inline-size:100%;margin:var(--space-0) var(--space-0) var(--space-4);padding:var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control)}",
  // The legend heads its group in the shared type scale and wraps a long
  // heading inside the fieldset rather than widening it.
  // The legend's own block padding keeps its text clear of the fieldset's top
  // border, and its inline padding spaces it from the group's side edge.
  "legend{font-size:var(--size-md);font-weight:var(--weight-semibold);max-inline-size:100%;overflow-wrap:anywhere;padding:var(--space-1) var(--space-2)}",
  "input,textarea,select{width:100%;max-width:100%;min-height:24px;padding:var(--space-2);font-family:var(--font-sans);font-size:var(--size-base);line-height:var(--line-height);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text)}",
  "textarea{min-height:5rem}",
  // One rule carries the common declarations every action shares — the plain
  // button and the three variant classes — so a link form and a button form of
  // the same variant resolve to the same font, semibold weight, 8 px radius,
  // alignment, padding and wrapping rule. A plain button is the outlined
  // secondary action by default, so several forms on one page never all become
  // primary. Each variant's own colours, border, margin and target minimum stay
  // in its own rule below.
  "button,.action-primary,.action-secondary,.action-danger{margin-top:var(--space-4);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;border-radius:var(--radius-control);max-width:100%}",
  "button{cursor:pointer;min-height:24px;min-width:24px;border:1px solid var(--control-border);background:var(--surface);color:var(--text)}",
  // The neutral hover fill is scoped to the plain button: every variant owns
  // its own hover paint below, so no hover state drops a label onto a
  // background it does not contrast with. `:where()` adds no specificity, so
  // the variant rules always win over the neutral fill.
  "button:where(:not(.action-primary)):where(:not(.action-danger)):where(:not(.action-secondary)):hover{background:var(--surface-muted)}",
  ".action-primary{border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);min-height:44px;min-width:44px}",
  // A visited action link keeps the action's own pair: `a:visited` would
  // otherwise leave the visited colour on the accent background.
  ".action-primary:link,.action-primary:visited{color:var(--on-accent)}",
  ".action-primary:hover{background:var(--surface-muted);color:var(--accent)}",
  // An outlined secondary action carries a complete border in both forms, as a
  // button and as a link, so a list's Add link reads as the same control the
  // forms and the header use.
  ".action-secondary{border:1px solid var(--control-border);background:var(--surface);color:var(--text)}",
  // A secondary action link keeps its own text pair on a visited page too, so a
  // list's Add action never turns into the visited link colour, and its label
  // wraps at its spaces rather than mid-word.
  ".action-secondary:link,.action-secondary:visited{color:var(--text)}",
  ".action-secondary:hover{background:var(--surface-muted)}",
  ".action-danger{border:1px solid var(--danger-line);background:var(--danger-bg);color:var(--danger-text);min-height:44px;min-width:44px}",
  ".action-danger:link,.action-danger:visited{color:var(--danger-text)}",
  // A danger action inverts its own pair on hover and keeps both the text and
  // the boundary visible there.
  ".action-danger:hover{background:var(--danger-text);color:var(--danger-bg);border-color:var(--danger-text)}",
  // The filled primary treatment belongs to `.action-primary` alone: a
  // principal create, save or import submit carries that class, so no second
  // form-scoped override repeats the accent fill. At most one primary action
  // stands in a page body.

  "[role=alert]{color:var(--danger-text);font-weight:var(--weight-semibold)}",
  // A panel is a solid surface with a 1 px decorative divider and 16 px padding.
  ".summary{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4);margin:var(--space-4) 0}",
  // A record summary is one grid of a shrinkable facts track and an auto-width
  // trailing Edit track, with the Edit link aligned to the facts' top so the two
  // read as one row however long a value wraps.
  ".summary{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-2) var(--space-4);align-items:start;min-width:0}",
  ".summary>dl{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".summary dt{font-weight:var(--weight-semibold);color:var(--muted)}",
  ".summary dd{margin:var(--space-0) var(--space-0) var(--space-2);min-width:0;overflow-wrap:anywhere}",
  // The summary's trailing action is the panel's one Edit link: the same
  // outlined secondary control as a row's Edit, with its own top margin reset
  // so it sits on the facts' first line rather than below them.
  ".summary>.action-secondary{margin-top:var(--space-0);justify-self:end}",
  ".summary ul{margin:var(--space-2) 0 0;padding-left:var(--space-6)}",
  ".section{border-top:1px solid var(--divider);padding-top:var(--space-3);margin-top:var(--space-6)}",
  // The record detail panels sit below the full-width summary in their own
  // grid: one shrinkable track by default, so they stack in DOM order, and a
  // lone panel fills its area rather than sitting in half of it.
  ".detail-grid,.grid{display:grid;gap:var(--space-4);grid-template-columns:minmax(0,1fr)}",
  ".detail-grid>*,.grid>*{min-width:0}",
  // A quiet empty-text line (a blank Context or Notes) is one plain sentence
  // above the panels; it takes no panel treatment and no heading of its own.
  ".record-empty{color:var(--muted);margin:var(--space-4) 0 var(--space-0)}",
  ".rows{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  // A compact row is separated from its neighbour by a bottom rule, never a
  // panel, a card or a shadow.
  // The pager is one wrapping flex row: previous, the page count and the row
  // range and next sit in order with a token gap between them, so the controls
  // never run together and the two counts stay separate from both. The markup
  // is unchanged; only this layout rule places its children.
  ".pager{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-2)}",
  ".row{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);align-items:baseline;border-bottom:1px solid var(--divider);padding:var(--space-2) var(--space-0);min-width:0}",
  ".row>*{min-width:0;overflow-wrap:anywhere}",
  // The row-child shrink rule lets a long stored value wrap inside its row;
  // the anchor's own 24x24 minimum is restored after it, so a compact row's
  // title or Edit link keeps a usable target. The `:where()` exclusion adds no
  // specificity and keeps a primary action's own 44x44 minimum untouched.
  ".row>a:where(:not(.action-primary)):where(:not(.action-danger)),.due-row>a:where(:not(.action-primary)):where(:not(.action-danger)){min-width:24px;min-height:24px}",
  // An editable work or meeting row is two tracks: its content shrinks and
  // wraps, and its trailing Edit keeps an auto width beside it, so a long title
  // never pushes the action onto a line of its own.
  ".row:has(>.row-content){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:var(--space-1) var(--space-4)}",
  ".row-content{min-width:0;overflow-wrap:anywhere}",
  ".row>.row-edit{margin-top:var(--space-0);justify-self:end}",
  // Wide content scrolls in its own container, leaving room for focus outlines.
  ".table-scroll{max-width:100%;overflow-x:auto;overflow-y:visible;padding:var(--space-2);scroll-padding:var(--space-2)}",
  "table{width:100%;border-collapse:collapse;min-width:32rem}",
  "th,td{padding:var(--space-2);border-bottom:1px solid var(--divider);text-align:left;vertical-align:top;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
  // A short column heading keeps its label whole and on one line, so the
  // table's own horizontal scroller, not the text, accommodates any extra
  // width. `text-wrap` is used rather than `white-space`, so nothing is
  // clipped or truncated. A cell's stored value still wraps anywhere, because
  // a record title is prose.
  "th{overflow-wrap:normal;text-wrap:nowrap}",
  "th{font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--muted)}",
  // Dates and counts read in tabular numerals: the shared shell sets them on
  // dates and on the figures a page states, so a tally lines up in a column
  // and never shifts as it changes.
  "time,small,dd,.field-value{font-variant-numeric:tabular-nums}",
  ".due-summary{font-weight:var(--weight-semibold);font-variant-numeric:tabular-nums}",
  ".due-filter{max-width:32rem}",
  ".due-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".due-row{border-bottom:1px solid var(--divider);padding:var(--space-2) var(--space-0);min-width:0;display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4)}",
  ".due-row>*{min-width:0;overflow-wrap:anywhere}",
  ".group-heading h2{margin-bottom:var(--space-1)}",
  ".field{display:flex;flex-wrap:wrap;gap:0 var(--space-2);min-width:0}",
  ".field-label{font-weight:var(--weight-semibold);color:var(--muted)}",
  ".field-value{min-width:0;overflow-wrap:anywhere}",
  // The closed archive disclosure's summary is an actionable disclosure like
  // the header's Menu and New summaries: token padding and at least a 24x24
  // target, keeping its native list-item display and disclosure marker. The
  // shared `summary:focus-visible` rule supplies its focus ring.
  ".archive-control>summary{padding:var(--space-2) var(--space-3);min-width:24px;min-height:24px;cursor:pointer}",
  ".archive-notice{border:1px solid var(--warning-line);border-left-width:var(--space-1);background:var(--warning-bg);color:var(--warning-text);padding:var(--space-2) var(--space-3);margin:var(--space-3) 0;border-radius:var(--radius-control)}",
  // Labelled rounded badges: the text label stays visible and the pair carries
  // the semantic meaning in both themes.
  // A short status label stays on one line: the badge offers no mid-word break
  // point and keeps its own single line, while the collection table's scroller
  // accommodates any extra width.
  ".badge{display:inline-block;overflow-wrap:normal;text-wrap:nowrap;border-radius:var(--radius-pill);padding:var(--space-0) var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height-badge);background:var(--info-bg);color:var(--info-text);border:1px solid var(--info-line)}",
  ".badge-info{background:var(--info-bg);color:var(--info-text);border-color:var(--info-line)}",
  ".badge-success{background:var(--success-bg);color:var(--success-text);border-color:var(--success-line)}",
  ".badge-warning{background:var(--warning-bg);color:var(--warning-text);border-color:var(--warning-line)}",
  ".badge-danger{background:var(--danger-bg);color:var(--danger-text);border-color:var(--danger-line)}",
  // The neutral badge re-points the base rule's info pair at the muted surface,
  // the body text and the ordinary border, so an unknown status reads as a
  // plain label rather than borrowing a semantic colour.
  '.badge[data-tone="neutral"]{background:var(--surface-muted);color:var(--text);border-color:var(--border)}',
  ".grid{display:grid;gap:var(--space-4);grid-template-columns:minmax(0,1fr)}",
  ".grid>*{min-width:0}",
  // At 901 px the masthead spans both tracks across the whole viewport, the
  // rail becomes a visible 14 rem column backed by the surface and separated
  // from the work area by one divider, the phone Menu is absent, and the
  // content keeps 32 px inline padding. `New…` sits at the trailing edge.
  "@media (min-width:901px){.layout{grid-template-areas:'masthead masthead' 'sidebar content';grid-template-columns:14rem minmax(0,1fr);gap:var(--space-0) var(--space-0);padding:var(--space-0)}.masthead{padding:var(--space-3) var(--space-6)}.masthead .phone-menu{display:none}.masthead .new-menu{margin-left:auto}.sidebar{display:block;grid-area:sidebar;background:var(--surface);border-right:1px solid var(--divider);padding:var(--space-4)}.sidebar .primary-nav ul{margin-top:var(--space-0)}.content{padding:var(--space-0) var(--space-8);min-width:0}}",
  // Home is the one page with two working panels. Below the desktop breakpoint
  // the grid is a single shrinking track with 16 px gaps, so the summary, the
  // attention groups, the activity feed and the engagement overview read in one
  // column in that order. A sole populated panel fills the track it is given.
  ".home-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-4);min-width:0}",
  ".home-grid>*{min-width:0}",
  ".home-panel{min-width:0;overflow-wrap:anywhere}",
  // The compact creation area: the two work starts sit together as adjacent
  // targets with a token gap, the engagement disclosure stays in normal flow
  // below them, and the whole area wraps its own line on a narrow screen.
  ".home-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);margin-top:var(--space-6);min-width:0}",
  ".home-actions>p{margin:var(--space-0)}",
  // The disclosure is one more item on the same wrapped line as the two work
  // starts rather than a full-width bar, so the three add controls read alike.
  ".home-actions .add-engagement{flex:0 1 auto;min-width:0;margin:var(--space-0)}",
  // The engagement disclosure's summary is one more outlined secondary control
  // beside the two work starts, so the three add controls read as the same kind
  // of thing while the disclosure keeps its native marker and keyboard behaviour.
  ".home-actions .add-engagement>summary{padding:var(--space-2) var(--space-4);min-width:24px;min-height:24px;margin-top:var(--space-0);cursor:pointer;font-weight:var(--weight-semibold);font-size:var(--size-base);line-height:var(--line-height);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);overflow-wrap:anywhere}",
  // The disclosure's own list stays in normal flow below its summary inside the
  // wrapped area, so an open disclosure pushes the page down rather than over it.
  ".home-actions .add-engagement ul.rows{margin-top:var(--space-2);min-width:0}",
  // A Home group holds its heading, its range and one ul.rows; nothing here
  // draws a panel around a group, so the rows stay compact.
  ".home-panel .group{min-width:0}",
  ".home-empty{font-weight:var(--weight-semibold)}",
  // Top level, after the desktop block closes: a rule nested inside the
  // desktop query would never apply on a phone.
  // The dark theme re-points `--focus`, so the shared outline rule already
  // resolves the dark focus colour: there is no second, dark-only outline
  // declaration, and the scroller keeps its own edge in both themes.
  ".table-scroll:focus-visible{scroll-margin:var(--space-2)}",
  // A phone field label is real HTML text only inside the Tasks table's phone
  // layout: above that breakpoint the desktop column header already names the
  // field, so the label is not shown at all.
  ".tasks-table .phone-label{display:none}",
  // At 901 px both populated panels share the working width: the attention
  // work takes the wider 2fr track and the secondary panel the narrower 1fr,
  // with the larger 24 px token gap between them. A sole populated panel keeps
  // a single track and fills the work area rather than sitting in half of it.
  "@media (min-width:901px){.home-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.home-grid.home-single{grid-template-columns:minmax(0,1fr)}}",
  // At the same desktop breakpoint the record detail panels take the wider
  // first track and the narrower companion, with the larger 24 px token gap;
  // a lone panel spans both tracks, including beside a quiet empty-text line.
  "@media (min-width:901px){.detail-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.detail-grid.detail-single{grid-template-columns:minmax(0,1fr)}}",
  // A hierarchy detail (a client, engagement or project) uses the same detail
  // grid with two sections per row at the desktop breakpoint, and its final
  // Record management panel spans the whole width below them. The nested
  // engagement content shrinks and wraps inside its own row.
  ".hierarchy-detail .engagement-content{min-width:0;overflow-wrap:anywhere}",
  ".hierarchy-detail .engagement-content>:first-child{margin-top:var(--space-0)}",
  ".hierarchy-detail .engagement-content ul.rows{margin-top:var(--space-1)}",
  ".hierarchy-detail .engagement-content .scope-counts{margin-bottom:var(--space-0);font-weight:var(--weight-semibold);color:var(--muted)}",
  ".hierarchy-detail .engagement-content ul+p{margin-bottom:var(--space-0)}",
  "@media (min-width:901px){.detail-grid.hierarchy-detail{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--space-6)}.detail-grid.hierarchy-detail>.grid-span-last{grid-column:1/-1}}",
  // The phone h1 is 28 px in rem: a top-level query, sibling to the desktop
  // one above, so it narrows the shell's side gutters to 12 px and the title
  // to the phone size at 560 px and below.
  "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.masthead{padding:var(--space-3) var(--space-3)}.content{padding:var(--space-0) var(--space-3) var(--space-8)}.tasks-table{min-width:0;width:100%;max-width:100%;display:block}.tasks-table>thead,.tasks-table>tbody{display:block;min-width:0;max-width:100%}.tasks-table>thead>tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3);min-width:0}.tasks-table>thead>tr>th{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0) var(--space-0) var(--space-1);max-width:100%}.tasks-table>thead>tr>th.col-status,.tasks-table>thead>tr>th.col-owner{position:absolute;width:1px;height:1px;margin:0;padding:0;border:var(--space-0) solid var(--divider);clip:rect(0 0 0 0);clip-path:inset(50%)}.tasks-table>tbody>tr{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-1) var(--space-3);min-width:0;max-width:100%;border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0)}.tasks-table>tbody>tr>td{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0);min-width:0;max-width:100%;overflow-wrap:anywhere;grid-column:1}.tasks-table .phone-label{display:block;font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted)}.tasks-table td.cell-title{order:1}.tasks-table td.cell-status{order:2}.tasks-table td.cell-due{order:3}.tasks-table td.cell-owner{order:4}.tasks-table td.cell-client{order:5}}",
].join("");

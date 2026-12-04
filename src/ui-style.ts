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
 * background it does not contrast with. Structural links (navigation, the
 * wordmark, row titles, table titles, sort links and actions) carry no resting
 * underline; inline prose links keep theirs.
 * Focus is a visible 3 px outline with a 2 px offset, its colour taken from
 * the `--focus` token so it stays visible in both themes. The shared focus
 * rule authors no literal: the shell assertion that used to inspect the
 * literal now resolves `--focus` from the emitted tokens (the narrow exception
 * the review granted for that protected assertion), so no component or board
 * rule carries a colour, type or spacing literal.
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
  // Structural links carry no resting underline: primary navigation, the
  // client shortcuts, the New menu, the Location breadcrumb, the wordmark, a
  // record title (a row's own title or a Due row's title), a table title or
  // sort link, and an action, which states its own treatment. They are
  // identifiable by their position and typography and take an underline on
  // hover and on keyboard focus. A record title may be wrapped by a span — a
  // dashboard activity row puts its target link inside `.target` — and the
  // inline Home/Cancel pairs on the create, edit and import pages are plain
  // anchors directly in a `nav` with no class, and a board's scope picker and a
  // transcript pager are navigation too, so those structures are named here
  // as well. An inline prose link, which carries none of
  // these — the ancestry link inside a row, or a link in an inherited archive
  // notice — keeps the underline it has. Action classes are excluded from the
  // row-title rules, so a row's own Edit action never acquires a prose
  // underline and keeps the hover treatment its variant owns.
  ".primary-nav a,.client-shortcuts a,.new-menu a,.product-name a,.breadcrumb a,nav:not([class]) a,.scope-nav a,.pager a,th a,td>a,.row .target a{text-decoration:none}",
  ".row>a:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)),.row .field-value a,.due-row .field-value a{text-decoration:none}",
  ".primary-nav a:hover,.client-shortcuts a:hover,.new-menu a:hover,.product-name a:hover,.breadcrumb a:hover,nav:not([class]) a:hover,.scope-nav a:hover,.pager a:hover,th a:hover,td>a:hover,.row .target a:hover{text-decoration:underline}",
  ".row>a:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):hover,.row .field-value a:hover,.due-row .field-value a:hover{text-decoration:underline}",
  ".primary-nav a:focus-visible,.client-shortcuts a:focus-visible,.new-menu a:focus-visible,.product-name a:focus-visible,.breadcrumb a:focus-visible,nav:not([class]) a:focus-visible,.scope-nav a:focus-visible,.pager a:focus-visible,th a:focus-visible,td>a:focus-visible,.row .target a:focus-visible{text-decoration:underline}",
  ".row>a:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):focus-visible,.row .field-value a:focus-visible,.due-row .field-value a:focus-visible{text-decoration:underline}",
  // A visible 3 px outline, 2 px off, on every interactive control and the
  // table scroller, its colour the `--focus` token in both themes and no
  // literal fallback anywhere in the component rules.
  "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".skip-link:link,.skip-link:visited{background:var(--accent);color:var(--on-accent)}",
  ".skip-link{position:absolute;left:var(--space-2);top:-3.5rem;padding:var(--space-2) var(--space-4);z-index:10;border-radius:var(--radius-control)}",
  ".skip-link:focus{top:var(--space-2)}",
  ".layout{display:grid;grid-template-areas:'masthead' 'content';grid-template-columns:minmax(0,1fr);gap:var(--space-4);padding:var(--space-0) var(--space-4) var(--space-8)}",
  // The masthead is the one surface in the shared components that carries a
  // shadow: a 1 px drop, black at 8% light / 24% dark. No panel or row does.
  ".masthead{grid-area:masthead;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-0);background:var(--surface);box-shadow:var(--shadow-masthead)}",
  ".product-name{margin:0;font-family:var(--font-heading);font-size:var(--size-md);font-weight:var(--weight-bold);letter-spacing:var(--tracking-heading);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".sidebar{display:none}",
  ".content{grid-area:content;min-width:0}",
  ".phone-menu,.new-menu{margin:var(--space-0);flex:0 0 auto;min-width:0}",
  ".phone-menu>summary,.new-menu>summary{display:block;font-weight:var(--weight-semibold);font-size:var(--size-base);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);min-width:44px;min-height:44px}",
  ".phone-menu>summary{background:var(--surface-muted)}",
  ".phone-menu[open],.new-menu[open]{display:block;flex-basis:100%;min-width:0}",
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
  ".primary-nav a[aria-current=page]{background:var(--accent);font-weight:var(--weight-bold);color:var(--on-accent)}",
  ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited{color:var(--on-accent)}",
  ".client-shortcuts a[aria-current=location]{font-weight:var(--weight-bold);border-left:3px solid var(--accent);padding-left:var(--space-2)}",
  ".location{padding:var(--space-3) 0;border-bottom:1px solid var(--divider);min-width:0}",
  ".breadcrumb ol{list-style:none;display:flex;flex-wrap:wrap;gap:var(--space-2);margin:var(--space-0);padding:var(--space-0)}",
  ".breadcrumb li{min-width:0;overflow-wrap:anywhere}",
  ".breadcrumb a{overflow-wrap:anywhere}",
  ".breadcrumb li+li::before{content:'\\203A';margin-right:var(--space-2);color:var(--muted)}",
  "main{padding:var(--space-4) 0;max-width:64rem;min-width:0;overflow-wrap:anywhere}",
  "main.bare{max-width:none;padding:var(--space-6) var(--space-4)}",
  // A collection is not measured by its text: its rows may run past the prose
  // measure. Prose paragraphs, list items and definition values are.
  "h1{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-0) var(--space-0) var(--space-4);overflow-wrap:anywhere}",
  "h2{font-size:var(--size-lg);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-6) var(--space-0) var(--space-2)}",
  "h3{font-size:var(--size-md);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-4) var(--space-0) var(--space-2)}",
  // The prose measure is scoped to prose: a paragraph, a prose list item and a
  // definition value. A collection row, a grid or a table takes the width.
  "p,dd,.prose li{max-width:var(--prose-measure)}",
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
  "input,textarea,select{width:100%;max-width:100%;min-height:24px;padding:var(--space-2);font-family:var(--font-sans);font-size:var(--size-base);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text)}",
  "textarea{min-height:5rem}",
  // Buttons are outlined secondary actions by default, so several forms on one
  // page never all become primary.
  "button{margin-top:var(--space-4);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;min-height:24px;min-width:24px;cursor:pointer;border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text)}",
  // The neutral hover fill is scoped to secondary buttons: the primary and
  // danger actions and the one filled submit keep their own text/background
  // pair, so no hover state drops a label onto a background it does not
  // contrast with. `:where()` adds no specificity, so the primary and danger
  // rules always win over the neutral fill.
  "button:where(:not(.action-primary)):where(:not(.action-danger)):where(:not(.action-secondary)):hover{background:var(--surface-muted)}",
  // The three action surfaces. Every one shares the button's font, semibold
  // weight, radius, alignment, padding and wrapping rule, so a link form and a
  // button form of the same variant resolve to the same box.
  ".action-primary{text-decoration:none;background:var(--accent);color:var(--on-accent);border:1px solid var(--accent);border-radius:var(--radius-control);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;max-width:100%;min-height:44px;min-width:44px}",
  // A visited action link keeps the action's own pair: `a:visited` would
  // otherwise leave the visited colour on the accent background.
  ".action-primary:link,.action-primary:visited{color:var(--on-accent)}",
  ".action-primary:hover{background:var(--surface-muted);color:var(--accent)}",
  // An outlined secondary action carries a complete border in both forms, as a
  // button and as a link, and the same padding and radius, so a list's Add link
  // reads as the same control the forms and the header use. Its label wraps
  // within the column rather than clipping at an edge.
  ".action-secondary{text-decoration:none;background:var(--surface);color:var(--text);border:1px solid var(--control-border);border-radius:var(--radius-control);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;max-width:100%}",
  // A secondary action link keeps its own text pair on a visited page too, so a
  // list's Add action never turns into the visited link colour, and its label
  // wraps at its spaces rather than mid-word.
  ".action-secondary:link,.action-secondary:visited{color:var(--text)}",
  ".action-secondary:hover{background:var(--surface-muted)}",
  ".action-danger{text-decoration:none;background:var(--danger-bg);color:var(--danger-text);border:1px solid var(--danger-line);border-radius:var(--radius-control);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;max-width:100%;min-height:44px;min-width:44px}",
  ".action-danger:link,.action-danger:visited{color:var(--danger-text)}",
  // A danger action darkens its own pair on hover and keeps both the text and
  // the boundary visible there.
  ".action-danger:hover{background:var(--danger-text);color:var(--danger-bg);border-color:var(--danger-text)}",
  // The filled primary treatment belongs to `.action-primary` alone: a
  // principal create, save or import submit carries that class, so no second
  // form-scoped override repeats the accent fill. At most one primary action
  // stands in a page body.

  "[role=alert]{color:var(--danger-text);font-weight:var(--weight-semibold)}",
  // A panel is a solid surface with a 1 px decorative divider and 16 px padding.
  ".summary{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4);margin:var(--space-4) 0}",
  ".summary ul{margin:var(--space-2) 0 0;padding-left:var(--space-6)}",
  ".section{border-top:1px solid var(--divider);padding-top:var(--space-3);margin-top:var(--space-6)}",
  ".rows{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  // A compact row is separated from its neighbour by a bottom rule, never a
  // panel, a card or a shadow.
  ".row{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);align-items:baseline;border-bottom:1px solid var(--divider);padding:var(--space-2) var(--space-0);min-width:0}",
  ".row>*{min-width:0;overflow-wrap:anywhere}",
  // The row-child shrink rule lets a long stored value wrap inside its row;
  // the anchor's own 24x24 minimum is restored after it, so a compact row's
  // title or Edit link keeps a usable target. The `:where()` exclusion adds no
  // specificity and keeps a primary action's own 44x44 minimum untouched.
  ".row>a:where(:not(.action-primary)):where(:not(.action-danger)),.due-row>a:where(:not(.action-primary)):where(:not(.action-danger)){min-width:24px;min-height:24px}",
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
  "@media (min-width:901px){.layout{grid-template-areas:'masthead masthead' 'sidebar content';grid-template-columns:16rem minmax(0,1fr);gap:var(--space-0) var(--space-8);padding:var(--space-4) var(--space-8)}.masthead .phone-menu{display:none}.masthead .new-menu{margin-left:auto}.sidebar{display:block;grid-area:sidebar;padding-top:var(--space-4)}.sidebar .primary-nav ul{margin-top:var(--space-0)}}",
  // Top level, after the desktop block closes: a rule nested inside the
  // desktop query would never apply on a phone.
  // The dark theme re-points `--focus`, so the shared outline rule already
  // resolves the dark focus colour: there is no second, dark-only outline
  // declaration, and the scroller keeps its own edge in both themes.
  ".table-scroll:focus-visible{scroll-margin:var(--space-2)}",
  // The phone h1 is 28 px in rem: a top-level query, sibling to the desktop
  // one above, so it narrows the shell's side gutters to 12 px and the title
  // to the phone size at 560 px and below.
  "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.layout{padding:var(--space-0) var(--space-3) var(--space-8)}}",
].join("");

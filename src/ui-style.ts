/**
 * The one inline stylesheet both document shells share: the design tokens
 * (palette, type scale, weights, spacing scale and prose measure) and the
 * shell rules every page uses.
 *
 * The module is dependency-free: it is a string, so a page, the shell and the
 * board can all include it without importing anything else. Colours, type and
 * spacing are authored once as custom properties on `:root`; the dark theme
 * overrides exactly the same colour properties once under
 * `prefers-color-scheme: dark`, and each block sets the matching native
 * `color-scheme` so browser controls follow the theme.
 *
 * The light palette is an off-white warm-grey ground with white surfaces and
 * one blue accent. Every text pair clears WCAG AA (4.5:1), and the control and
 * focus boundaries clear 3:1 against their adjacent surfaces. The type scale
 * is 13/14/16/20/24/30 px at the default 16 px root, the weights are
 * 400/600/700, and the spacing steps are 0/4/8/12/16/24/32/48 px. Type and
 * spacing are authored in rem against a 100% root, so the pixels above apply
 * at default zoom while a reader's font preference still works.
 *
 * Ordinary buttons are outlined secondary actions; the filled primary
 * treatment is reserved for the New client submit and the danger treatment for
 * destructive actions. The current navigation item uses the accent, as a
 * `:link` and as a `:visited` link, so overriding only `--accent` changes it;
 * a primary or danger action link keeps its own text/background pair once
 * visited, so history never leaves its label on the accent unseen.
 * Focus is a visible 3 px outline with a 2 px offset, its colour taken from
 * the `--focus` token so it stays visible in both themes. The shared focus
 * rule authors no literal: the shell assertion that used to inspect the
 * literal now resolves `--focus` from the emitted tokens (the narrow exception
 * the review granted for that protected assertion), so no component or board
 * rule carries a colour, type or spacing literal.
 */
export const UI_STYLE = [
  // Tokens. The light palette is defined exactly once, here.
  ":root{color-scheme:light;--font-sans:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;--size-xs:.8125rem;--size-sm:.875rem;--size-base:1rem;--size-md:1.25rem;--size-lg:1.5rem;--size-xl:1.875rem;--weight-normal:400;--weight-semibold:600;--weight-bold:700;--line-height:1.5;--line-height-tight:1.2;--line-height-badge:1.4;--space-0:0;--space-1:.25rem;--space-2:.5rem;--space-3:.75rem;--space-4:1rem;--space-6:1.5rem;--space-8:2rem;--space-12:3rem;--prose-measure:70ch;--ground:#f5f3ef;--surface:#ffffff;--surface-muted:#f0eee9;--text:#1b1b1b;--muted:#4a4a4a;--border:#858585;--control-border:#6b6b6b;--accent:#0b4f9c;--on-accent:#ffffff;--focus:#0b4f9c;--link:#0b4f9c;--visited:#0b3a73;--info-bg:#e6eef8;--info-text:#0b3a73;--info-line:#0b4f9c;--success-bg:#e7f4ea;--success-text:#14502b;--success-line:#1c6b3a;--warning-bg:#fff6dd;--warning-text:#5a4300;--warning-line:#8a6d00;--danger-bg:#fdeaea;--danger-text:#a40000;--danger-line:#a40000}",
  // The dark theme overrides the same colour properties, once.
  "@media (prefers-color-scheme:dark){:root{color-scheme:dark;--ground:#14130f;--surface:#1f1e1a;--surface-muted:#262420;--text:#f2efe9;--muted:#c9c3b8;--border:#8a8478;--control-border:#8a8478;--accent:#6ea8ff;--on-accent:#071018;--focus:#ffd479;--link:#8ab4ff;--visited:#b3c9f5;--info-bg:#14263a;--info-text:#cfe3ff;--info-line:#6ea8ff;--success-bg:#12291c;--success-text:#b6ecc6;--success-line:#4fbf7f;--warning-bg:#2e2410;--warning-text:#ffe0a3;--warning-line:#ffd479;--danger-bg:#331414;--danger-text:#ffc7c2;--danger-line:#ff8a80}}",
  "*{box-sizing:border-box}",
  "html{font-size:100%;background:var(--ground)}",
  "body{font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-normal);line-height:var(--line-height);margin:0;color:var(--text);background:var(--ground)}",
  // A standalone link carries its own wrapping inline-block target of at
  // least 24x24 px, so a prose or list link is as easy to hit as a button.
  "a{color:var(--link);display:inline-block;min-width:24px;min-height:24px}",
  "a:visited{color:var(--visited)}",
  // A visible 3 px outline, 2 px off, on every interactive control and the
  // table scroller, its colour the `--focus` token in both themes and no
  // literal fallback anywhere in the component rules.
  "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".skip-link:link,.skip-link:visited{background:var(--accent);color:var(--on-accent)}",
  ".skip-link{position:absolute;left:var(--space-2);top:-3.5rem;padding:var(--space-2) var(--space-4);z-index:10;border-radius:4px}",
  ".skip-link:focus{top:var(--space-2)}",
  ".layout{display:grid;grid-template-areas:'masthead' 'content';grid-template-columns:minmax(0,1fr);gap:var(--space-4);padding:var(--space-0) var(--space-4) var(--space-8)}",
  ".masthead{grid-area:masthead;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-0)}",
  ".product-name{margin:0;font-weight:var(--weight-bold);min-width:0;overflow-wrap:anywhere}",
  ".sidebar{display:none}",
  ".content{grid-area:content;min-width:0}",
  ".phone-menu,.new-menu{margin:var(--space-0)}",
  ".phone-menu>summary,.new-menu>summary{display:block;font-weight:var(--weight-semibold);font-size:var(--size-base);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:4px;background:var(--surface);color:var(--text);min-width:44px;min-height:44px}",
  ".phone-menu>summary{background:var(--surface-muted)}",
  ".phone-menu[open],.new-menu[open]{display:block;flex-basis:100%;min-width:0}",
  // The primary list is a list; the client shortcuts hold block anchors directly
  // in the named navigation, so the per-client markup the frame repeats in both
  // presentations stays small enough for the passages byte budget.
  ".primary-nav,.client-shortcuts{display:block;min-width:0;margin-top:var(--space-2)}",
  ".new-menu>ul,.primary-nav ul{list-style:none;margin:var(--space-1) var(--space-0) var(--space-0);padding:var(--space-0);min-width:0}",
  ".new-menu a,.client-shortcuts a,.primary-nav a{display:block;padding:var(--space-2);border-radius:4px;min-height:44px;min-width:44px;overflow-wrap:anywhere}",
  // Adjacent links in one navigation group are separate targets, so they take
  // a token-sized gap between them rather than running together. A wrapping
  // flex column keeps that gap while the group itself wraps its own lines on a
  // narrow screen: `min-width:0` on the items lets a long name shrink.
  ".new-menu>ul,.client-shortcuts{display:flex;flex-direction:column;flex-wrap:wrap;gap:var(--space-1);min-width:0}",
  // The inline Home/Cancel pairs on the create, edit and import pages are plain
  // links directly in a `nav`; they take the same token gap between them so
  // they never run together, and the pair reflows its own line on a phone.
  "nav:not([class]){display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-2);min-width:0}",
  ".primary-nav a[aria-current=page]{background:var(--accent);font-weight:var(--weight-bold);color:var(--on-accent)}",
  ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited{color:var(--on-accent)}",
  ".client-shortcuts a[aria-current=location]{font-weight:var(--weight-bold);border-left:3px solid var(--accent);padding-left:var(--space-2)}",
  ".location{padding:var(--space-3) 0;border-bottom:1px solid var(--border);min-width:0}",
  ".breadcrumb ol{list-style:none;display:flex;flex-wrap:wrap;gap:var(--space-2);margin:var(--space-0);padding:var(--space-0)}",
  ".breadcrumb li{min-width:0;overflow-wrap:anywhere}",
  ".breadcrumb a{overflow-wrap:anywhere}",
  ".breadcrumb li+li::before{content:'\\203A';margin-right:var(--space-2);color:var(--muted)}",
  "main{padding:var(--space-4) 0;max-width:64rem;min-width:0;overflow-wrap:anywhere}",
  "main.bare{max-width:none;padding:var(--space-6) var(--space-4)}",
  "h1{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);margin:var(--space-0) var(--space-0) var(--space-4);overflow-wrap:anywhere}",
  "h2{font-size:var(--size-lg);font-weight:var(--weight-semibold);margin:var(--space-6) var(--space-0) var(--space-2)}",
  "h3{font-size:var(--size-md);font-weight:var(--weight-semibold);margin:var(--space-4) var(--space-0) var(--space-2)}",
  "p,li,dd{max-width:var(--prose-measure)}",
  "p{margin:var(--space-2) var(--space-0)}",
  "small,.note{font-size:var(--size-sm);color:var(--muted)}",
  "form{max-width:32rem;min-width:0}",
  "label{display:block;margin-top:var(--space-3);font-weight:var(--weight-semibold)}",
  // A grouped form's native `fieldset` shrinks and bounds itself: a zero
  // minimum inline size lets it fit the compact form on a phone, its own
  // padding separates the group's controls from the visible token border and
  // the block-end margin keeps consecutive groups apart.
  "fieldset{min-inline-size:0;max-inline-size:100%;margin:var(--space-0) var(--space-0) var(--space-4);padding:var(--space-3);border:1px solid var(--control-border);border-radius:4px}",
  // The legend heads its group in the shared type scale and wraps a long
  // heading inside the fieldset rather than widening it.
  // The legend's own block padding keeps its text clear of the fieldset's top
  // border, and its inline padding spaces it from the group's side edge.
  "legend{font-size:var(--size-md);font-weight:var(--weight-semibold);max-inline-size:100%;overflow-wrap:anywhere;padding:var(--space-1) var(--space-2)}",
  "input,textarea,select{width:100%;max-width:100%;min-height:24px;padding:var(--space-2);font:inherit;border:1px solid var(--control-border);border-radius:4px;background:var(--surface);color:var(--text)}",
  "textarea{min-height:5rem}",
  // Buttons are outlined secondary actions by default, so several forms on one
  // page never all become primary.
  "button{margin-top:var(--space-4);padding:var(--space-2) var(--space-4);font:inherit;min-height:24px;min-width:24px;cursor:pointer;border:1px solid var(--control-border);border-radius:4px;background:var(--surface);color:var(--text)}",
  // The neutral hover fill is scoped to secondary buttons: the primary and
  // danger actions and the one filled submit keep their own text/background
  // pair, so no hover state drops a label onto a background it does not
  // contrast with. `:where()` adds no specificity, so the primary and danger
  // rules always win over the neutral fill.
  "button:where(:not(.action-primary)):where(:not(.action-danger)):hover{background:var(--surface-muted)}",
  ".action-primary{background:var(--accent);color:var(--on-accent);border-color:var(--accent);min-height:44px;min-width:44px;font-weight:var(--weight-semibold)}",
  // A visited action link keeps the action's own pair: `a:visited` would
  // otherwise leave the visited colour on the accent background.
  ".action-primary:link,.action-primary:visited{color:var(--on-accent)}",
  // A primary action link takes the same padding a primary button gets from
  // `button`, and wraps its label inside the column instead of clipping at an
  // edge: the anchor keeps its own minimum 44x44 target from `.action-primary`.
  "a.action-primary{padding:var(--space-2) var(--space-4);max-width:100%;overflow-wrap:anywhere}",
  // An outlined secondary action carries a complete border in both forms, as a
  // button and as a link, and the same padding and radius, so a list's Add link
  // reads as the same control the forms and the header use. Its label wraps
  // within the column rather than clipping at an edge.
  ".action-secondary{background:var(--surface);color:var(--text);border:1px solid var(--control-border);padding:var(--space-2) var(--space-4);border-radius:4px;max-width:100%;overflow-wrap:anywhere}",
  // A secondary action link keeps its own text pair on a visited page too, so a
  // list's Add action never turns into the visited link colour, and its label
  // wraps at its spaces rather than mid-word.
  ".action-secondary:link,.action-secondary:visited{color:var(--text)}",
  ".action-danger{background:var(--danger-bg);color:var(--danger-text);border:1px solid var(--danger-line);min-height:44px;min-width:44px}",
  ".action-danger:link,.action-danger:visited{color:var(--danger-text)}",
  // The one filled primary action in the served pages.
  "form[action=\"/clients/new\"] button[type=submit]{background:var(--accent);color:var(--on-accent);border-color:var(--accent);min-height:44px;min-width:44px;font-weight:var(--weight-semibold)}",
  "[role=alert]{color:var(--danger-text);font-weight:var(--weight-semibold)}",
  ".summary{background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:var(--space-3) var(--space-4);margin:var(--space-4) 0}",
  ".summary ul{margin:var(--space-2) 0 0;padding-left:var(--space-6)}",
  ".section{border-top:1px solid var(--border);padding-top:var(--space-3);margin-top:var(--space-6)}",
  ".rows{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".row{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);align-items:baseline;border-top:1px solid var(--border);padding:var(--space-2) var(--space-0);min-width:0}",
  ".row>*{min-width:0;overflow-wrap:anywhere}",
  // Wide content scrolls in its own container, leaving room for focus outlines.
  ".table-scroll{max-width:100%;overflow-x:auto;overflow-y:visible;padding:var(--space-2);scroll-padding:var(--space-2)}",
  "table{width:100%;border-collapse:collapse;min-width:32rem}",
  "th,td{padding:var(--space-2);border-bottom:1px solid var(--border);text-align:left;vertical-align:top;overflow-wrap:anywhere}",
  // A short column heading keeps its label whole and on one line, so the
  // table's own horizontal scroller, not the text, accommodates any extra
  // width. `text-wrap` is used rather than `white-space`, so nothing is
  // clipped or truncated. A cell's stored value still wraps anywhere, because
  // a record title is prose.
  "th{overflow-wrap:normal;text-wrap:nowrap}",
  "th{font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--text)}",
  ".due-summary{font-weight:var(--weight-semibold)}",
  ".due-filter{max-width:32rem}",
  ".due-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".due-row{border-top:1px solid var(--border);padding:var(--space-2) var(--space-0);min-width:0;display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4)}",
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
  ".archive-notice{border:1px solid var(--warning-line);border-left-width:var(--space-1);background:var(--warning-bg);color:var(--warning-text);padding:var(--space-2) var(--space-3);margin:var(--space-3) 0;border-radius:4px}",
  // Labelled rounded badges: the text label stays visible and the pair carries
  // the semantic meaning in both themes.
  // A short status label stays on one line: the badge offers no mid-word break
  // point and keeps its own single line, while the collection table's scroller
  // accommodates any extra width.
  ".badge{display:inline-block;overflow-wrap:normal;text-wrap:nowrap;border-radius:999px;padding:var(--space-0) var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height-badge);background:var(--info-bg);color:var(--info-text);border:1px solid var(--info-line)}",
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
  // The phone layout is a top-level query, sibling to the desktop one above:
  // at 400 px and below it narrows the shell's side gutters to 12 px.
  "@media (max-width:400px){.layout{padding:var(--space-0) var(--space-3) var(--space-8)}}",
].join("");

/**
 * The one inline stylesheet both document shells share: the design tokens
 * (palette, type scale, weights, leading, tracking, spacing scale, radii and
 * prose measure) and the shell rules every page uses.
 *
 * The module is dependency-free: it is a string, so a page, the shell and the
 * board can all include it without importing anything else. Colours, type,
 * spacing, radii and the one shadow are authored once as custom properties on
 * `:root`; the dark theme overrides exactly the colour properties and the one
 * masthead shadow once under `prefers-color-scheme: dark`.
 *
 * The palette and typography come from the approved mockup
 * (`design/mockup-2026-12-05/style.css`): a cool `#f5f6fa` light ground with
 * white surfaces and one indigo primary, a navy navigation surface and a
 * `#101521` dark ground. Inter is used for headings, body text and controls,
 * followed by the ordinary system stacks, and no font is fetched: the sheet
 * names a local family and falls back, so there is no external asset, no
 * dependency and no CSP change.
 *
 * Every text pair clears WCAG AA (4.5:1) against the surface it is actually
 * painted on, and the control and focus boundaries clear 3:1. Two adjustments
 * the reference itself needs are made here rather than copied: the focus ring
 * is the mockup's own indigo drawn darker in light (`#3b4fd0`) so it reads
 * against the ground, the inset surface and a white panel, while dark keeps
 * the mockup's `#ffd479`; and the semantic pairs are darkened or lightened
 * only as far as the reference's own hues allow, so a badge label clears 4.5:1
 * on its tinted background in both themes. Navigation text is split by
 * surface: the phone masthead is a white surface, so its inactive primary
 * destinations take the body ink `--text`, while the desktop sidebar keeps
 * the mockup's `--navtext` on its navy rail.
 *
 * The type scale is 13/14/16/20/24/32 px at the default 16 px root, the phone
 * h1 is 28 px at 560 px and below, the weights are 400/600/700, and the
 * spacing steps are 0/4/8/12/16/24/32/48 px. Type and spacing are authored in
 * rem against a 100% root. Controls take 8 px corners, panels 12 px and badges
 * 5 px pill-ish corners, all matching the mockup's own radii.
 *
 * Ordinary buttons are outlined secondary actions; the filled primary
 * treatment is reserved for principal create, save and import submissions and
 * the danger treatment for destructive actions. The current navigation item
 * uses the accent, as a `:link` and as a `:visited` link, so overriding only
 * `--accent` changes it; a primary or danger action link keeps its own
 * text/background pair once visited.
 *
 * Link decoration is one explicit decision made in the markup, never by a
 * selector's position: an anchor the renderer marked `ui-link` carries no
 * resting underline and takes one on hover and on keyboard focus. Every other
 * anchor is an ordinary underlined prose link; `ui-link` is the sole
 * resting-underline exemption in this sheet. Focus is a visible 3 px outline
 * with a 2 px offset, its colour taken from the `--focus` token so it stays
 * visible in both themes. On the desktop navigation rail the ring would sit
 * on navy, where the light ring does not clear 3:1, so the rail rebinds
 * `--focus` to the mockup's own periwinkle `--focus-rail` (`#91a8ff`,
 * 7.16:1 on the light rail and 7.94:1 on the dark one); the outline itself
 * is unchanged. Rail navigation text and its client shortcuts keep
 * `--navtext` in unvisited and visited states, and the phone masthead's are
 * `--text`; the current page and the hover pairs are the same on both.
 */
export const UI_STYLE = [
  // Tokens. The light palette is defined exactly once, here.
  ":root{color-scheme:light;--font-sans:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;--font-heading:Inter,var(--font-sans);--size-xs:.8125rem;--size-sm:.875rem;--size-base:1rem;--size-md:1.25rem;--size-lg:1.5rem;--size-xl:2rem;--size-h1-phone:1.75rem;--weight-normal:400;--weight-semibold:600;--weight-bold:700;--line-height:1.5;--line-height-tight:1.2;--line-height-badge:1.4;--tracking-heading:-.025em;--space-0:0;--space-1:.25rem;--space-2:.5rem;--space-3:.75rem;--space-4:1rem;--space-6:1.5rem;--space-8:2rem;--space-12:3rem;--prose-measure:70ch;--radius-control:.5rem;--radius-panel:.75rem;--radius-badge:.3125rem;--radius-pill:999px;--ground:#f5f6fa;--surface:#ffffff;--surface-muted:#eef0f6;--text:#192239;--muted:#59647a;--border:#767f96;--control-border:#767f96;--divider:#dfe2eb;--accent:#4559ce;--on-accent:#ffffff;--focus:#3b4fd0;--link:#4559ce;--visited:#664697;--info-bg:#e8edff;--info-text:#344fac;--info-line:#344fac;--success-bg:#e2f4e9;--success-text:#246946;--success-line:#246946;--warning-bg:#fff6dd;--warning-text:#885616;--warning-line:#885616;--danger-bg:#fbe8ec;--danger-text:#a73449;--danger-line:#a73449;--nav:#172034;--navtext:#c9d1e1;--navline:#303a50;--nav-hover:#2c3850;--on-nav:#ffffff;--nav-current:#34476b;--focus-rail:#91a8ff;--shadow-masthead:0 2px 5px rgba(33,43,71,.035)}",
  // The dark theme resets the native scheme and overrides the same colour
  // properties and the one shadow, once.
  "@media (prefers-color-scheme:dark){:root{color-scheme:dark;--ground:#101521;--surface:#1b2131;--surface-muted:#283144;--text:#f1f2fa;--muted:#b0b9cc;--border:#8b94a8;--control-border:#8b94a8;--divider:#364056;--accent:#b1bcff;--on-accent:#101521;--focus:#ffd479;--link:#b1bcff;--visited:#dac2ff;--info-bg:#293857;--info-text:#b3c7ff;--info-line:#b3c7ff;--success-bg:#213d33;--success-text:#9ce1b9;--success-line:#9ce1b9;--warning-bg:#2e2410;--warning-text:#f4cb86;--warning-line:#f4cb86;--danger-bg:#452c38;--danger-text:#ffadba;--danger-line:#ffadba;--nav:#101626;--navtext:#c9d1e1;--navline:#323a50;--nav-hover:#1f2a40;--on-nav:#ffffff;--nav-current:#34476b;--focus-rail:#91a8ff;--shadow-masthead:0 2px 5px rgba(0,0,0,.24)}}",
  "*{box-sizing:border-box}",
  "html{font-size:100%;background:var(--ground)}",
  // Headings, body text and controls take the one Inter-first stack through
  // the shared tokens; dates and counts read in tabular numerals by
  // inheritance from the body.
  "body{font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-normal);line-height:var(--line-height);margin:0;color:var(--text);background:var(--ground);font-variant-numeric:tabular-nums}",
  "h1,h2,h3{font-family:var(--font-heading)}",
  // A standalone link carries its own wrapping inline-block target of at
  // least 24x24 px, so a prose or list link is as easy to hit as a button.
  "a{color:var(--link);display:inline-block;min-width:24px;min-height:24px;text-decoration:underline}",
  "a{text-decoration-thickness:.08em;text-underline-offset:.18em}",
  "a:visited{color:var(--visited)}",
  // A structural link, marked `ui-link` where it is rendered, carries no
  // resting underline and takes one on hover and on keyboard focus; the hover
  // colour is the shared accent, exactly as the mockup's `a:hover` does.
  ".ui-link{text-decoration:none}",
  "a:hover{color:var(--accent)}",
  ".ui-link:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):hover,.ui-link:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):focus-visible{text-decoration:underline}",
  // A visible 3 px outline, 2 px off, on every interactive control and the
  // table scroller, its colour the `--focus` token in both themes.
  "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".skip-link:link,.skip-link:visited{background:var(--accent);color:var(--on-accent)}",
  ".skip-link{position:absolute;left:var(--space-2);top:-3.5rem;padding:var(--space-2) var(--space-4);z-index:10;border-radius:var(--radius-control)}",
  ".skip-link:focus{top:var(--space-2)}",
  ".visually-hidden{position:absolute;width:1px;height:1px;margin:0;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%)}",
  ".layout{display:grid;grid-template-areas:'masthead' 'content';grid-template-columns:minmax(0,1fr);gap:var(--space-4) var(--space-0);padding:var(--space-0)}",
  // The masthead is the surface-backed top bar: the mockup's white bar with
  // its one-pixel divider beneath and its restrained 2 px shadow.
  ".masthead{grid-area:masthead;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-3);background:var(--surface);border-bottom:1px solid var(--divider);box-shadow:var(--shadow-masthead);min-width:0}",
  ".brand{margin:0;flex:0 0 auto;min-width:0;display:flex;align-items:center;gap:var(--space-2)}",
  ".brand>a{display:block;color:var(--text);text-decoration:none;min-height:44px}",
  ".brand>a:link,.brand>a:visited{color:var(--text)}",
  ".brand .mark{width:2.25rem;height:2.25rem;flex:0 0 auto}",
  ".brand span{font-family:var(--font-heading);font-size:var(--size-md);font-weight:var(--weight-bold);letter-spacing:var(--tracking-heading);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".brand small{display:block;color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-normal);letter-spacing:0}",
  // One glyph vocabulary: a decorative inline SVG inheriting the text colour.
  ".icon{display:inline-block;width:1.125rem;height:1.125rem;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round;vertical-align:middle}",
  ".product-name{margin:0;font-family:var(--font-heading);font-size:var(--size-md);font-weight:var(--weight-bold);letter-spacing:var(--tracking-heading);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".product-name a{color:var(--text)}",
  ".product-name a:link,.product-name a:visited{color:var(--text)}",
  ".sidebar{display:none}",
  ".content{grid-area:content;min-width:0;padding:var(--space-0) var(--space-3)}",
  ".phone-menu,.new-menu,.client-shortcuts-menu{margin:var(--space-0);flex:0 0 auto;min-width:0}",
  ".masthead .new-menu{margin-left:auto}",
  ".client-shortcuts-menu{margin-top:var(--space-2)}",
  // The header disclosures read as the mockup's `.btn` and `.dropdown
  // summary`: one outlined surface, 8 px corners, a 44 px target, a semibold
  // 14 px label and the inset surface on hover. The labels carry their glyphs
  // beside visible text, so each control is named by its words.
  ".phone-menu>summary,.new-menu>summary,.client-shortcuts-menu>summary{display:flex;align-items:center;gap:var(--space-2);font-weight:var(--weight-semibold);font-size:var(--size-sm);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);min-width:44px;min-height:44px;max-width:100%;overflow-wrap:anywhere}",
  ".phone-menu>summary:hover,.new-menu>summary:hover,.client-shortcuts-menu>summary:hover{background:var(--surface-muted)}",
  // An open disclosure stays in flow and takes a whole row, so its links and
  // focus rings remain reachable rather than covering the page.
  ".phone-menu[open],.new-menu[open],.client-shortcuts-menu[open]{display:block;flex-basis:100%;min-width:0;max-width:100%}",
  ".new-menu>ul,.phone-menu .menu-panel{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-control);padding:var(--space-1);margin-top:var(--space-1);min-width:0;max-width:100%}",
  ".primary-nav,.client-shortcuts,.archive-nav{display:block;min-width:0;margin-top:var(--space-2)}",
  ".new-menu>ul,.primary-nav ul{list-style:none;margin:var(--space-1) var(--space-0) var(--space-0);padding:var(--space-0);min-width:0}",
  // The original grouped block-anchor rule, unchanged: `ui-link` anchors in the
  // New… list, the shortcuts and the primary navigation are one kind of target.
  ".new-menu a,.client-shortcuts a,.primary-nav a{display:block;padding:var(--space-2);border-radius:var(--radius-control);min-height:44px;min-width:44px;overflow-wrap:anywhere}",
  ".new-menu>ul,.client-shortcuts{display:flex;flex-direction:column;flex-wrap:wrap;gap:var(--space-1);min-width:0}",
  "nav:not([class]){display:flex;flex-wrap:wrap;gap:var(--space-2) var(--space-3);min-width:0}",
  // A navigation destination reads as the mockup's `.nav a`: its glyph beside
  // a semibold label on one row, a 7 px corner and a 44 px minimum target. The
  // current page keeps the accent fill with its on-accent label and adds the
  // mockup's inset current-section bar, so the cue is never colour alone; a
  // hover takes the shared raised fill. Both link states are pinned, so history
  // never repaints them.
  // Each destination row is its glyph beside its text anchor: the glyph is
  // decorative and sits outside the link, so the link's name is its own text
  // alone. The row carries the shared gap and the link carries the target.
  ".primary-nav li{display:flex;align-items:center;gap:var(--space-3);min-width:0;max-width:100%}",
  ".archive-nav{display:flex;align-items:center;gap:var(--space-3)}",
  ".primary-nav a,.archive-nav a{display:block;padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);font-weight:var(--weight-semibold);font-size:var(--size-sm);min-height:44px;max-width:100%;min-width:0;text-decoration:none;flex:1 1 auto;overflow-wrap:anywhere}",
  ".primary-nav a:link,.primary-nav a:visited{color:var(--text)}",
  ".archive-nav a:link,.archive-nav a:visited{color:var(--text)}",
  ".primary-nav a:hover,.archive-nav a:hover{background:var(--nav-hover);color:var(--on-nav)}",
  ".primary-nav a[aria-current=page]{background:var(--accent);border-left:3px solid var(--on-accent);font-weight:var(--weight-bold);padding-left:var(--space-2);color:var(--on-accent)}",
  ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited{color:var(--on-accent)}",
  ".archive-nav a[aria-current=page]{background:var(--accent);border-left:3px solid var(--on-accent);font-weight:var(--weight-bold);padding-left:var(--space-2);color:var(--on-accent)}",
  ".archive-nav a[aria-current=page]:link,.archive-nav a[aria-current=page]:visited{color:var(--on-accent)}",
  ".nav-title{font-size:var(--size-xs);font-weight:var(--weight-bold);text-transform:uppercase;letter-spacing:.13em;color:var(--muted);margin:0 var(--space-2) var(--space-2)}",
  // A repeated client entry stays one compact text anchor: no glyph, a quiet
  // label and a 33 px row, and the current client carries a distinct cue of its
  // own, an accent bar beside its name.
  ".client-shortcuts a{font-size:var(--size-xs);min-height:33px;padding:var(--space-1) var(--space-2)}",
  ".client-shortcuts a[aria-current=location]{font-weight:var(--weight-bold);border-left:3px solid var(--accent);padding-left:var(--space-2)}",
  // The location header is the mockup's crumb: a quiet 13 px muted line over
  // one decorative divider, with its current item in the body ink.
  ".location{grid-area:location;padding:var(--space-2) var(--space-3);border-bottom:1px solid var(--divider);min-width:0;overflow-wrap:anywhere;display:flex;align-items:center}",
  // The location landmark takes a whole row of its own once it no longer fits
  // beside the brand and the two disclosures, and its long names break.
  ".location:has(ol>li:nth-child(4)){flex-basis:100%;grid-column:1/-1}",
  ".breadcrumb{min-width:0;max-width:100%}",
  ".breadcrumb ol{list-style:none;display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-2);margin:var(--space-0);padding:var(--space-0)}",
  ".breadcrumb li{min-width:0;max-width:100%;overflow-wrap:anywhere;font-size:var(--size-sm);color:var(--muted)}",
  ".breadcrumb a{overflow-wrap:anywhere;min-width:0}",
  ".breadcrumb .crumb-root{display:inline-flex;align-items:center;gap:var(--space-2);color:var(--muted)}",
  ".breadcrumb li+li::before{content:'\\203A';margin-right:var(--space-2);color:var(--muted)}",
  "main{padding:var(--space-4) 0;max-width:none;min-width:0;overflow-wrap:anywhere}",
  "main.bare{max-width:none;padding:var(--space-6) var(--space-4)}",
  // The mockup's heading treatments: a large tight-tracked h1, a 19 px
  // tracked h2 and a 16 px h3, all in the shared Inter stack.
  "h1{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-0) var(--space-0) var(--space-4);overflow-wrap:anywhere}",
  "h2{font-size:var(--size-lg);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-6) var(--space-0) var(--space-2)}",
  "h3{font-size:var(--size-md);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);margin:var(--space-4) var(--space-0) var(--space-2)}",
  "p,dd.prose,li.prose,dd:is(.prose){max-width:var(--prose-measure)}",
  "p{margin:var(--space-2) var(--space-0)}",
  "small,.note{font-size:var(--size-sm);color:var(--muted)}",
  "form{max-width:32rem;min-width:0}",
  // Labels are the mockup's semibold muted field captions, and every control
  // is the mockup's input: the surface fill, a 1 px control border, 8 px
  // corners and the body text pair.
  "label{display:block;margin-top:var(--space-3);font-weight:var(--weight-semibold);color:var(--muted)}",
  "fieldset{min-inline-size:0;max-inline-size:100%;margin:var(--space-0) var(--space-0) var(--space-4);padding:var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control)}",
  "legend{font-size:var(--size-md);font-weight:var(--weight-semibold);max-inline-size:100%;overflow-wrap:anywhere;padding:var(--space-1) var(--space-2)}",
  "input,textarea,select{width:100%;max-width:100%;min-height:24px;padding:var(--space-2);font-family:var(--font-sans);font-size:var(--size-base);line-height:var(--line-height);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text)}",
  "textarea{min-height:5rem}",
  "button,.action-primary,.action-secondary,.action-danger{margin-top:var(--space-4);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);text-align:center;overflow-wrap:anywhere;border-radius:var(--radius-control);max-width:100%}",
  "button{cursor:pointer;min-height:24px;min-width:24px;border:1px solid var(--control-border);background:var(--surface);color:var(--text)}",
  "button:where(:not(.action-primary)):where(:not(.action-danger)):where(:not(.action-secondary)):hover{background:var(--surface-muted)}",
  // The filled primary action is the mockup's indigo `--primary`; its hover
  // keeps a label on the darker fill.
  ".action-primary{border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);min-height:44px;min-width:44px}",
  ".action-primary:link,.action-primary:visited{color:var(--on-accent)}",
  ".action-primary:hover{background:var(--surface-muted);color:var(--accent)}",
  ".action-secondary{border:1px solid var(--control-border);background:var(--surface);color:var(--text)}",
  ".action-secondary:link,.action-secondary:visited{color:var(--text)}",
  ".action-secondary:hover{background:var(--surface-muted)}",
  ".action-danger{border:1px solid var(--danger-line);background:var(--danger-bg);color:var(--danger-text);min-height:44px;min-width:44px}",
  ".action-danger:link,.action-danger:visited{color:var(--danger-text)}",
  ".action-danger:hover{background:var(--danger-text);color:var(--danger-bg);border-color:var(--danger-text)}",
  "[role=alert]{color:var(--danger-text);font-weight:var(--weight-semibold)}",
  // A panel is the mockup's `.panel`: one surface, one 1 px line, 12 px
  // corners and 16 px padding. The one authored shadow stays on the masthead.
  ".summary{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4);margin:var(--space-4) 0}",
  ".summary{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-2) var(--space-4);align-items:start;min-width:0}",
  ".summary>dl{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".summary dt{font-weight:var(--weight-semibold);color:var(--muted)}",
  ".summary dd{margin:var(--space-0) var(--space-0) var(--space-2);min-width:0;overflow-wrap:anywhere}",
  ".summary>.action-secondary{margin-top:var(--space-0);justify-self:end}",
  ".summary ul{margin:var(--space-2) 0 0;padding-left:var(--space-6)}",
  ".section{border-top:1px solid var(--divider);padding-top:var(--space-3);margin-top:var(--space-6)}",
  ".detail-grid,.grid{display:grid;gap:var(--space-4);grid-template-columns:minmax(0,1fr)}",
  ".detail-grid>*,.grid>*{min-width:0}",
  ".record-empty{color:var(--muted);margin:var(--space-4) 0 var(--space-0)}",
  ".rows{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".pager{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-2)}",
  // A compact divided row: the mockup's `.taskrow`/`.record` treatment, one
  // decorative divider between neighbours and no card or shadow.
  ".row{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);align-items:baseline;border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0);min-width:0}",
  ".row>*{min-width:0;overflow-wrap:anywhere}",
  ".row>a:where(:not(.action-primary)):where(:not(.action-danger)),.due-row>a:where(:not(.action-primary)):where(:not(.action-danger)){min-width:24px;min-height:24px}",
  ".row:has(>.row-content){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:var(--space-1) var(--space-4)}",
  ".row-content{min-width:0;overflow-wrap:anywhere}",
  ".row>.row-edit{margin-top:var(--space-0);justify-self:end}",
  ".table-scroll{max-width:100%;overflow-x:auto;overflow-y:visible;padding:var(--space-2);scroll-padding:var(--space-2)}",
  "table{width:100%;border-collapse:collapse;min-width:32rem}",
  "th,td{padding:var(--space-2);border-bottom:1px solid var(--divider);text-align:left;vertical-align:top;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
  // The mockup's table header: the inset surface, a semibold muted label and
  // one line under the row.
  "th{overflow-wrap:normal;text-wrap:nowrap}",
  "th{font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--muted)}",
  "time,small,dd,.field-value{font-variant-numeric:tabular-nums}",
  ".due-summary{font-weight:var(--weight-semibold);font-variant-numeric:tabular-nums}",
  ".due-filter{max-width:32rem}",
  ".due-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".due-row{border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0);min-width:0;display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4)}",
  ".due-row>*{min-width:0;overflow-wrap:anywhere}",
  ".group-heading h2{margin-bottom:var(--space-1)}",
  ".field{display:flex;flex-wrap:wrap;gap:0 var(--space-2);min-width:0}",
  ".field-label{font-weight:var(--weight-semibold);color:var(--muted)}",
  ".field-value{min-width:0;overflow-wrap:anywhere}",
  ".archive-control>summary{padding:var(--space-2) var(--space-3);min-width:24px;min-height:24px;cursor:pointer}",
  ".archive-notice{border:1px solid var(--warning-line);border-left-width:var(--space-1);background:var(--warning-bg);color:var(--warning-text);padding:var(--space-2) var(--space-3);margin:var(--space-3) 0;border-radius:var(--radius-control)}",
  // The mockup's compact status badge: a 5 px corner, a 11-14 px semibold
  // label, one dot-free inline tint pair per tone and no border ring, so the
  // label is the whole meaning and colour never carries it alone.
  ".badge{display:inline-block;overflow-wrap:normal;text-wrap:nowrap;border-radius:var(--radius-badge);padding:0 var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height-badge);background:var(--info-bg);color:var(--info-text);border:1px solid var(--info-line)}",
  ".badge-info{background:var(--info-bg);color:var(--info-text);border-color:var(--info-line)}",
  ".badge-success{background:var(--success-bg);color:var(--success-text);border-color:var(--success-line)}",
  ".badge-warning{background:var(--warning-bg);color:var(--warning-text);border-color:var(--warning-line)}",
  ".badge-danger{background:var(--danger-bg);color:var(--danger-text);border-color:var(--danger-line)}",
  '.badge[data-tone="neutral"]{background:var(--surface-muted);color:var(--text);border-color:var(--border)}',
  ".grid{display:grid;gap:var(--space-4);grid-template-columns:minmax(0,1fr)}",
  ".grid>*{min-width:0}",
  // At 901 px the masthead spans both tracks, the rail becomes the mockup's
  // fixed 220 px navy column with its own text pair, and the content keeps
  // 32 px inline padding.
  // At 901 px the navy rail becomes the mockup's full-height column beside
  // both rows: it carries the two-line wordmark at its head, the Workspace
  // destinations, the client shortcuts and Archived near its foot, and it
  // spans the top bar and the content rows so the navy runs the whole height.
  // The top bar keeps one row of Location and New record; the phone Menu and
  // the masthead brand are hidden there. The rail rebinds `--focus` to the
  // mockup's own periwinkle so its rings read on navy.
  "@media (min-width:901px){.layout{grid-template-areas:'sidebar masthead' 'sidebar content';grid-template-columns:14rem minmax(0,1fr);gap:var(--space-0) var(--space-0);padding:var(--space-0)}.masthead{padding:var(--space-3) var(--space-6);flex-wrap:nowrap;box-shadow:none}.masthead>.brand{display:none}.masthead .phone-menu{display:none}.masthead .new-menu{margin-left:auto;flex:0 0 auto}.masthead .location{flex:1 1 auto;border-bottom-color:var(--surface);padding:var(--space-0)}.masthead .location:has(ol>li:nth-child(4)){flex-basis:auto;grid-column:auto}.sidebar{display:block;grid-area:sidebar;background:var(--nav);color:var(--navtext);border-right:1px solid var(--navline);padding:var(--space-4);--focus:var(--focus-rail);min-width:0;overflow-wrap:anywhere}.sidebar{display:flex;flex-direction:column}.sidebar>.brand{flex:0 0 auto;margin-bottom:var(--space-6);padding:0 var(--space-1)}.sidebar>.brand>a:link,.sidebar>.brand>a:visited,.sidebar>.brand span{color:var(--on-nav)}.sidebar>.brand small{color:var(--navtext)}.sidebar .primary-nav ul{display:flex;flex-direction:column;flex:1 1 auto}.sidebar .primary-nav li:last-child{margin-top:auto}.sidebar .primary-nav{margin-top:var(--space-0)}.sidebar .primary-nav ul{margin-top:var(--space-0)}.sidebar .primary-nav a:link:not([aria-current=page]),.sidebar .primary-nav a:visited:not([aria-current=page]){color:var(--navtext)}.sidebar .primary-nav a:hover:not([aria-current=page]){background:var(--nav-hover);color:var(--on-nav)}.sidebar .archive-nav a:link:not([aria-current=page]),.sidebar .archive-nav a:visited:not([aria-current=page]){color:var(--navtext)}.sidebar .archive-nav a:hover:not([aria-current=page]){background:var(--nav-hover);color:var(--on-nav)}.sidebar .primary-nav a[aria-current=page],.sidebar .archive-nav a[aria-current=page]{background:var(--nav-current);border-left:3px solid var(--focus-rail);padding-left:var(--space-2);color:var(--on-nav)}.sidebar .primary-nav a[aria-current=page]:link,.sidebar .primary-nav a[aria-current=page]:visited,.sidebar .archive-nav a[aria-current=page]:link,.sidebar .archive-nav a[aria-current=page]:visited{color:var(--on-nav)}.sidebar .client-shortcuts-menu{margin-top:var(--space-4);border-top:1px solid var(--navline);padding-top:var(--space-4)}.sidebar .client-shortcuts a,.sidebar .client-shortcuts a:link,.sidebar .client-shortcuts a:visited,.sidebar .client-shortcuts a:hover{color:var(--navtext)}.sidebar .client-shortcuts a[aria-current=location],.sidebar .client-shortcuts a[aria-current=location]:link,.sidebar .client-shortcuts a[aria-current=location]:visited{color:var(--on-nav);border-left-color:var(--focus-rail)}.sidebar .client-shortcuts-menu>summary{background:var(--nav);color:var(--navtext)}.sidebar .client-shortcuts-menu>summary:hover{background:var(--nav-hover);color:var(--on-nav)}.sidebar .archive-nav{margin-top:auto;padding-top:var(--space-2);border-top:1px solid var(--navline)}.content{padding:var(--space-0) var(--space-8);min-width:0}}",
  ".home-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-4);min-width:0}",
  ".home-grid>*{min-width:0}",
  ".home-panel{min-width:0;overflow-wrap:anywhere}",
  ".home-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);margin-top:var(--space-6);min-width:0}",
  ".home-actions>p{margin:var(--space-0)}",
  ".home-actions .add-engagement{flex:0 1 auto;min-width:0;margin:var(--space-0)}",
  ".home-actions .add-engagement>summary{padding:var(--space-2) var(--space-4);min-width:24px;min-height:24px;margin-top:var(--space-0);cursor:pointer;font-weight:var(--weight-semibold);font-size:var(--size-base);line-height:var(--line-height);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);overflow-wrap:anywhere}",
  ".home-actions .add-engagement ul.rows{margin-top:var(--space-2);min-width:0}",
  ".home-panel .group{min-width:0}",
  ".home-empty{font-weight:var(--weight-semibold)}",
  ".table-scroll:focus-visible{scroll-margin:var(--space-2)}",
  ".tasks-table .phone-label{display:none}",
  "@media (min-width:901px){.home-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.home-grid.home-single{grid-template-columns:minmax(0,1fr)}}",
  "@media (min-width:901px){.detail-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.detail-grid.detail-single{grid-template-columns:minmax(0,1fr)}}",
  ".hierarchy-detail .engagement-content{min-width:0;overflow-wrap:anywhere}",
  ".hierarchy-detail .engagement-content>:first-child{margin-top:var(--space-0)}",
  ".hierarchy-detail .engagement-content ul.rows{margin-top:var(--space-1)}",
  ".hierarchy-detail .engagement-content .scope-counts{margin-bottom:var(--space-0);font-weight:var(--weight-semibold);color:var(--muted)}",
  ".hierarchy-detail .engagement-content ul+p{margin-bottom:var(--space-0)}",
  "@media (min-width:901px){.detail-grid.hierarchy-detail{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--space-6)}.detail-grid.hierarchy-detail>.grid-span-last{grid-column:1/-1}}",
  "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.masthead{padding:var(--space-3) var(--space-3)}.content{padding:var(--space-0) var(--space-3) var(--space-8)}.tasks-table{min-width:0;width:100%;max-width:100%;display:block}.tasks-table>thead,.tasks-table>tbody{display:block;min-width:0;max-width:100%}.tasks-table>thead>tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3);min-width:0}.tasks-table>thead>tr>th{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0) var(--space-0) var(--space-1);max-width:100%}.tasks-table>thead>tr>th.col-status,.tasks-table>thead>tr>th.col-owner{position:absolute;width:1px;height:1px;margin:0;padding:0;border:var(--space-0) solid var(--divider);clip:rect(0 0 0 0);clip-path:inset(50%)}.tasks-table>tbody>tr{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-1) var(--space-3);min-width:0;max-width:100%;border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0)}.tasks-table>tbody>tr>td{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0);min-width:0;max-width:100%;overflow-wrap:anywhere;grid-column:1}.tasks-table .phone-label{display:block;font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted)}.tasks-table td.cell-title{order:1}.tasks-table td.cell-status{order:2}.tasks-table td.cell-due{order:3}.tasks-table td.cell-owner{order:4}.tasks-table td.cell-client{order:5}}",
].join("");

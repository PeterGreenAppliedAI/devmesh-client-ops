/**
 * The one shared stylesheet both document shells link: the design tokens
 * (palette, type scale, weights, leading, tracking, spacing scale, radii and
 * prose measure) and the shell rules every page uses.
 *
 * The module is dependency-free: it is a string, so a page, the shell, the
 * board and the stylesheet server can all read it without importing anything
 * else. `src/ui-stylesheet.ts` names the content-addressed URL the same bytes
 * are served at and the two document shells link that one asset; no document
 * carries this string inline, so the sheet is fetched once and cached under
 * its digest. Colours, type,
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
/**
 * The transcript surfaces' own rules: one row per meeting source, one readable
 * quotation row per passage with its own facts, the pager and the conflict
 * entries. They are kept in their own array so a reader of the sheet can see
 * exactly which rules the transcript surfaces own; the passages planner no
 * longer measures CSS at all, so these bytes are not part of any page allowance
 * and the pagination is a function of the rendered HTML alone.
 */
const TRANSCRIPT_STYLES = [
  ".source-list{margin:var(--space-0)}",
  ".source-row{display:flex;flex-direction:column;align-items:stretch;gap:var(--space-1);min-width:0}",
  ".source-facts{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:var(--space-0) var(--space-4);margin:var(--space-0);font-size:var(--size-sm);min-width:0}",
  ".source-facts>dt{font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.08em;color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".source-facts>dd{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".source-views{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-3);margin:var(--space-1) var(--space-0) var(--space-0);min-width:0}",
  ".source-views>a{min-width:0;overflow-wrap:anywhere}",
  "[data-passages-source]{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:var(--space-0) var(--space-4);margin:var(--space-0);font-size:var(--size-sm);min-width:0}",
  "[data-passages-source]>dt{font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.08em;color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  "[data-passages-source]>dd{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  "[data-passages-views]{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-3);margin:var(--space-2) var(--space-0) var(--space-0);min-width:0}",
  ".passage-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  "[data-passage-row]{border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0);min-width:0;display:flex;flex-direction:column;gap:var(--space-2);scroll-margin-top:var(--space-4)}",
  "[data-passage-text]{margin:var(--space-0);max-width:var(--prose-measure);overflow-wrap:anywhere;white-space:pre-wrap;word-break:break-word;color:var(--text);font-size:var(--size-base);min-width:0}",
  "[data-passage-facts]{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:var(--space-0) var(--space-4);margin:var(--space-0);font-size:var(--size-xs);color:var(--muted);min-width:0}",
  "[data-passage-facts]>dt{font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  "[data-passage-facts]>dd{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  "[data-passage-row]>.passage-link{align-self:flex-start;font-size:var(--size-xs);min-width:0;overflow-wrap:anywhere}",
  ".pager{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);margin:var(--space-4) var(--space-0) var(--space-0);min-width:0}",
  ".pager>.page-number,.pager>.page-range{font-size:var(--size-sm);color:var(--muted);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".pager>a{display:inline-flex;align-items:center;min-height:44px;min-width:44px;font-weight:var(--weight-semibold);font-size:var(--size-sm);padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);justify-content:center;overflow-wrap:anywhere}",
  ".pager>a:link,.pager>a:visited{color:var(--text)}",
  ".pager>a:hover,.pager>a:focus-visible{background:var(--surface-muted);color:var(--accent)}",
  ".pager>a:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".conflict-list{margin:var(--space-2) var(--space-0) var(--space-0);padding:var(--space-0);min-width:0}",
  ".conflict-row{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:var(--space-1) var(--space-4);border-top:1px solid var(--divider);padding:var(--space-2) var(--space-0);min-width:0}",
  ".conflict-row>dt{font-weight:var(--weight-semibold);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".conflict-row>dd{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);margin:var(--space-0);min-width:0}",
  ".conflict-submitted,.conflict-kept{min-width:0;overflow-wrap:anywhere;white-space:pre-wrap}",
  ".conflict-kept{font-weight:var(--weight-semibold)}",
];

/**
 * The UTF-8 size of the transcript surfaces' own rules. Retained for
 * compatibility: it describes this array and is not part of any page budget,
 * because the passages planner accounts only for the HTML it emits.
 */
export const TRANSCRIPT_STYLE_BYTES = Buffer.byteLength(TRANSCRIPT_STYLES.join(""), "utf8");


/**
 * The shared live timer bar. Every colour is a theme token so both schemes
 * stay readable: the bar is the info-tint surface on the masthead, the pulse is
 * the accent mark, the clock is tabular, the square stop control takes the
 * accent pair, and the paused disclosure and idle dialog stay in flow. On a
 * phone the bar takes its own full-width row below the masthead controls; the
 * existing 901 px desktop switch brings it back onto the top bar row between
 * Location and New record. Long client names wrap while the controls keep
 * their reachable 44 px targets.
 */
const TIMER_STYLES = [
  ".timer{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-3);flex:1 0 100%;order:3;min-width:0;padding:var(--space-2) var(--space-3);background:var(--info-bg);color:var(--info-text);border:1px solid var(--info-line);border-radius:var(--radius-control)}",
  ".timer .live{display:flex;align-items:center;gap:var(--space-2);min-width:0;flex:1 1 auto;overflow-wrap:anywhere;font-size:var(--size-sm)}",
  ".timer .live strong{font-weight:var(--weight-bold);color:var(--text)}",
  ".timer .live>span:last-child{border-left:1px solid var(--info-line);padding-left:var(--space-2);font-weight:var(--weight-semibold);color:var(--info-text)}",
  // The pulse is a ring drawn with a border rather than a shadow, so the
  // masthead stays the one shadowed component in both schemes.
  ".timer .pulse{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--accent);border:3px solid var(--info-bg);outline:1px solid var(--info-line);outline-offset:2px}",
  ".timer time{font-variant-numeric:tabular-nums;font-weight:var(--weight-bold);font-size:var(--size-md);letter-spacing:var(--tracking-heading);color:var(--text);white-space:normal}",
  ".timer-controls,.timer-paused-actions{display:flex;align-items:center;gap:var(--space-2);flex:0 0 auto}",
  ".timer-controls form,.timer-paused-actions form{margin:var(--space-0);max-width:none}",
  // The paused actions keep their inline captions: they are wide, labelled
  // controls on their own row. The active controls are isolated below so the
  // compact glyph-only treatment can never reach the paused or idle buttons.
  ".timer-paused-actions button{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-1);margin-top:var(--space-0);min-width:44px;min-height:44px;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height)}",
  // One compact square target per active control: the glyph is centred in the
  // full 44 px reachable target and the short caption is taken out of the flow
  // until hover or keyboard focus, where it becomes a positioned caption over
  // the page rather than a change in the button's own size or place.
  ".timer-controls button{position:relative;display:inline-flex;align-items:center;justify-content:center;margin-top:var(--space-0);width:44px;min-width:44px;height:44px;min-height:44px;padding:var(--space-0);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:var(--line-height-tight)}",
  ".timer-controls button>span{display:none}",
  ".timer-controls button:is(:hover,:focus-visible)>span{display:block;position:absolute;top:calc(100% + 6px);left:50%;transform:translateX(-50%);padding:var(--space-1) var(--space-2);border-radius:var(--radius-control);background:var(--text);color:var(--surface);width:max-content;max-width:12rem;pointer-events:none;z-index:1}",
  ".timer-controls button:hover,.timer-paused-actions button:hover{background:var(--surface-muted)}",
  ".timer-controls button:not(:focus-visible):hover{outline:1px solid var(--accent);outline-offset:-1px}",
  ".timer-controls .stop{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}",
  ".timer-controls .stop:hover{background:var(--accent);color:var(--on-accent)}",
  ".timer .ico{width:16px;height:16px;stroke:none;fill:currentColor}",
  ".timer-paused{display:block;flex:1 0 100%;min-width:0;margin:var(--space-1) var(--space-0) var(--space-0)}",
  ".timer-paused>summary{cursor:pointer;font-weight:var(--weight-semibold);color:var(--info-text);overflow-wrap:anywhere}",
  ".timer-paused-actions{margin-top:var(--space-2);flex-wrap:wrap}",
  ".timer [data-timer-idle]{width:min(490px,calc(100% - 28px));max-height:92dvh;overflow:auto;padding:var(--space-4);border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text)}",
  ".timer [data-timer-idle]::backdrop{background:var(--navline)}",
  ".timer [data-timer-idle] h2{margin:var(--space-0) var(--space-0) var(--space-1);font-size:var(--size-lg)}",
  ".timer [data-timer-idle] p{margin:var(--space-1) var(--space-0);color:var(--muted);font-size:var(--size-sm)}",
  ".timer [data-timer-idle] [data-timer-idle-who]{color:var(--text);font-weight:var(--weight-semibold)}",
  ".timer .timer-idle-actions{display:flex;flex-direction:column;gap:var(--space-2);margin-top:var(--space-3)}",
  ".timer-idle-actions button{margin-top:var(--space-0);width:100%;min-height:44px;border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-weight:var(--weight-semibold)}",
  ".timer-idle-actions button.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}",
  ".timer-idle-actions button:hover{background:var(--surface-muted)}",
  ".timer-idle-actions form{margin:var(--space-0);max-width:none}",
  // The 901 px switch brings the bar back onto the masthead row between
  // Location and New record: the surrounding space is balanced by the bar's own
  // gap and padding rather than by widening the shared header controls.
  "@media (min-width:901px){.masthead .timer{flex:0 1 auto;order:0;min-width:0;max-width:100%;padding:var(--space-1) var(--space-2) var(--space-1) var(--space-4);border-radius:var(--radius-control);gap:var(--space-3)}.masthead .timer time{font-size:var(--size-md)}}",
  // On a phone the bar keeps its own full-width row below the header controls:
  // the client and kind stack beside the pulse when space is tight, the clock
  // and the two active targets keep their room, and long names and the paused
  // actions wrap instead of pushing the row wider than the screen.
  "@media (max-width:900px){.timer{gap:var(--space-2);padding:var(--space-2) var(--space-3)}.timer .live{flex:1 1 8rem}.timer time{flex:0 0 auto}.timer-paused-actions .ico{display:none}}",
  "@media (max-width:420px){.timer .live{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--space-1) var(--space-2);flex-basis:100%}.timer .live>span:last-child{grid-column:2;border-left-style:none;padding-left:var(--space-0)}.timer time{margin-left:auto}}",
];

/**
 * The shared time-entry editor surfaces: placement controls and editable
 * fields, the two-column ledger (panel plus amount card), the compact popovers
 * and dialogs, validation messages, the over-12-hour callout and the locked
 * state. Every colour is a theme token, so both schemes stay readable, and the
 * narrow-screen rule stacks fields and the amount card into one column.
 */
const TIME_EDITOR_STYLES = [
  ".te-editor,.te-editor-pop{display:flex;flex-direction:column;gap:var(--space-4);min-width:0}",
  // The manual and timer editors are forms, so the sheet's generic `form` cap of
  // 32 rem would squeeze their two-column ledger. A class-scoped selector beats
  // that element rule, whether the editor is the form itself or wraps one.
  "form.te-editor,form.te-editor-pop,.te-editor>form,.te-editor-pop>form{max-width:none;width:100%}",
  ".te-ledger{display:grid;grid-template-columns:minmax(0,2fr) minmax(315px,1fr);gap:var(--space-6);align-items:start;min-width:0}",
  ".te-panel,.te-estimate{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);min-width:0;padding:var(--space-0)}",
  ".te-pane-title{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-width:0}",
  ".te-pane-title h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-md);min-width:0;overflow-wrap:anywhere}",
  ".te-pane-title h2 .ico{width:18px;height:18px;color:var(--info-text)}",
  ".te-placement,.te-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-4);padding:var(--space-4);min-width:0;align-content:start}",
  ".te-placement .te-wide,.te-fields .te-wide{grid-column:1/-1}",
  ".te-field{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  ".te-label{font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".te-optional{font-weight:var(--weight-normal)}",
  ".te-control{display:flex;align-items:center;gap:var(--space-2);min-width:0;flex-wrap:wrap}",
  ".te-field input,.te-field select{min-height:44px;width:100%;min-width:0;flex:1 1 auto;padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".te-field input[readonly]{background:var(--soft);border-color:var(--divider);color:var(--muted)}",
  ".te-field input[aria-invalid=true],.te-field select[aria-invalid=true]{border-color:var(--danger-text)}",
  ".te-field-error{margin:var(--space-1) 0 0;color:var(--danger-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".te-hint{margin:var(--space-2) var(--space-0) var(--space-0);color:var(--muted);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".te-prerequisite{margin:var(--space-4) var(--space-4) var(--space-0);padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);background:var(--warning-bg);color:var(--warning-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".te-prerequisite[hidden],.te-hint[hidden]{display:none}",
  ".te-calc{padding:var(--space-4);min-width:0}",
  ".te-conversion{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);padding:var(--space-3) var(--space-4);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);min-width:0}",
  ".te-conversion div{display:flex;flex-direction:column;min-width:0}",
  ".te-conversion span{font-size:var(--size-xs)}",
  ".te-conversion b{font-size:var(--size-md);font-weight:var(--weight-bold);letter-spacing:var(--tracking-heading)}",
  ".te-conversion .ico{width:18px;height:18px;flex:0 0 auto}",
  ".te-amount{display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);border-top:1px solid var(--divider);padding:var(--space-4);min-width:0}",
  ".te-amount span{font-size:var(--size-sm);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".te-amount strong{font-size:var(--size-lg);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);overflow-wrap:anywhere}",
  ".te-amount strong[data-state=unpriced]{color:var(--muted);font-size:var(--size-base)}",
  ".te-commit{display:flex;align-items:center;gap:var(--space-3);flex-wrap:wrap;min-width:0}",
  ".te-commit .te-hint{margin:var(--space-0);flex:1 0 100%}",
  ".te-estimate .te-commit{border-top:1px solid var(--divider);padding:var(--space-4)}",
  // The amount card stacks its commit actions at desktop widths; the compact
  // dialogs keep their single-row action layout.
  "@media (min-width:1001px){.te-estimate .te-commit:not(.te-pop-commit){flex-direction:column;align-items:stretch}}",
  ".te-field select[disabled]{background:var(--soft);border-color:var(--divider);color:var(--muted)}",
  ".te-pop-commit{justify-content:flex-end}",
  ".te-readout{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto);gap:var(--space-1) var(--space-3);align-items:baseline;padding:var(--space-3) var(--space-0);border-top:1px solid var(--divider);font-size:var(--size-sm);color:var(--muted);min-width:0}",
  ".te-readout b{font-size:var(--size-base);font-weight:var(--weight-bold);color:var(--text);text-align:right;overflow-wrap:anywhere}",
  ".te-readout b[data-state=unpriced]{color:var(--muted)}",
  ".te-reset{min-height:44px;flex:0 0 auto;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-size:var(--size-sm);font-weight:var(--weight-semibold);cursor:pointer}",
  ".te-reset:hover{background:var(--surface-muted)}",
  ".te-session{background:var(--soft);border-bottom:1px solid var(--divider);padding:var(--space-4);min-width:0}",
  ".te-session-fields{grid-template-columns:repeat(3,minmax(0,1fr));padding:var(--space-0)}",
  ".te-session .te-hint{margin-top:var(--space-2)}",
  ".te-callout{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-2) var(--space-0) var(--space-0);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".te-callout .ico{margin-top:var(--space-1);width:16px;height:16px}",
  ".te-callout.te-warn{background:var(--warning-bg);color:var(--warning-text)}",
  ".te-callout[hidden]{display:none}",
  ".te-scope{margin:var(--space-0);padding:var(--space-2) var(--space-4);color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".te-dialog{width:min(490px,calc(100% - 28px));max-height:92dvh;overflow:auto;padding:var(--space-0);border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text);}",
  ".te-dialog::backdrop{background:var(--nav)}",
  ".te-dialog .te-pane-title{padding:var(--space-3) var(--space-4)}",
  ".te-pop-body{display:flex;flex-direction:column;gap:var(--space-3);padding:var(--space-4);min-width:0}",
  ".te-pop-body .te-fields,.te-pop-body .te-session-fields{padding:var(--space-0)}",
  ".te-pop-body .te-session{background:var(--soft);border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0)}",
  ".te-xbtn{display:inline-flex;align-items:center;justify-content:center;min-width:32px;min-height:32px;padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--radius-control);background:var(--surface);color:var(--muted);cursor:pointer}",
  ".te-xbtn:hover{background:var(--surface-muted)}",
  ".te-xbtn .ico{width:16px;height:16px}",
  ".te-locked .te-pop-body .te-hint{font-size:var(--size-base);color:var(--text)}",
  ".te-locked [data-invoice-number]{color:var(--text);overflow-wrap:anywhere}",
  // The ledger's amount card needs 315 px of its own track, so the two columns
  // stack well before the panel's fields would be squeezed past their values.
  "@media (max-width:1000px){.te-ledger{grid-template-columns:minmax(0,1fr)}}",
  "@media (max-width:760px){.te-ledger{grid-template-columns:minmax(0,1fr)}.te-placement,.te-fields,.te-session-fields{grid-template-columns:minmax(0,1fr)}.te-commit{flex-direction:column;align-items:stretch}}",
];

/**
 * The manual amount card's own additions: the full-width optional rate control,
 * the source inset's chain glyph and wrapping source label, the selection-aware
 * visibility of the static reference labels and the neutral readout that a
 * scriptless edit shows until recalculated. Every colour is a theme token and
 * every rule is scoped to the manual editor.
 */
const MANUAL_RATE_STYLES = [
  // The saved manual editor's own treatment, unchanged: the rate control, the
  // source inset, the selection-aware visibility of the static reference labels
  // and the neutral readout a scriptless edit shows until recalculated. These
  // rules are scoped to the saved editor form, so the new-entry card's approved
  // layout (below, scoped to form.te-editor-manual[data-mode="manual"]) is not
  // affected by them.
  ".te-estimate-manual .te-calc{display:flex;flex-direction:column;min-width:0}",
  ".te-rate-block{display:flex;flex-direction:column;gap:var(--space-1);margin-top:var(--space-4);min-width:0}",
  ".te-rate-block .te-control{flex-wrap:nowrap}",
  ".te-rate-block input{min-height:44px;width:100%;min-width:0;flex:1 1 auto;padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".te-rate-block input[aria-invalid=true]{border-color:var(--danger-text)}",
  ".te-rate-source{display:flex;align-items:flex-start;gap:var(--space-2);margin-top:var(--space-3);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);min-width:0}",
  ".te-rate-source .ico{width:16px;height:16px;flex:0 0 auto;margin-top:var(--space-1)}",
  ".te-source{margin:var(--space-0);font-size:var(--size-sm);line-height:var(--line-height);min-width:0;overflow-wrap:anywhere}",
  ".te-source b{font-variant-numeric:tabular-nums;color:var(--text);font-weight:var(--weight-bold)}",
  ".te-ref,.te-live-source{display:none}",
  ".te-editor-manual[data-live=true] .te-rate-source .te-ref{display:none}",
  ".te-editor-manual[data-live=true] .te-live-source{display:inline}",
  ".te-rate-help{margin-top:var(--space-2)}",
  // The two amount rows are mutually exclusive: the shared rule only lays a row out,
  // so each row's own display wins. The neutral readout stands in for the scriptless
  // server total, and the calculated row takes the card's full width once the editor
  // is live. The live flag lands on the editor form, so the live selectors reach the
  // card's rows through that form (or through the card itself when it is the root).
  ".te-estimate-manual .te-amount>div{align-items:center;justify-content:space-between;gap:var(--space-3);min-width:0;width:100%}",
  ".te-estimate-manual .te-amount>div.te-amount-neutral{display:flex}",
  ".te-estimate-manual .te-amount>div.te-amount-live{display:none}",
  ".te-editor-manual[data-live=true] .te-estimate-manual .te-amount>div.te-amount-live,.te-estimate-manual[data-live=true] .te-amount>div.te-amount-live{display:flex}",
  ".te-editor-manual[data-live=true] .te-estimate-manual .te-amount>div.te-amount-neutral,.te-editor-manual[data-live=true] .te-amount>div.te-amount-neutral{display:none}",
  ".te-estimate-manual .te-amount-neutral strong{color:var(--muted)}",
  // The approved Log time layout: the outer manual entry card, its wider
  // paired-field panel and the narrower 340 px amount panel beside it. Every
  // rule is scoped to the new-entry manual form so saved manual editors keep
  // their own treatment, and every colour is a theme token.
  'form.te-editor-manual[data-mode="manual"]{border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);padding:var(--space-4)}',
  'form.te-editor-manual[data-mode="manual"] .te-ledger{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:var(--space-6);align-items:start;min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-panel{border-radius:var(--radius-panel);border:1px solid var(--divider);min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-pane-title{border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-height:49px}',
  'form.te-editor-manual[data-mode="manual"] .te-pane-title h2 .ico{width:20px;height:20px;color:var(--link)}',
  'form.te-editor-manual[data-mode="manual"] .te-placement,form.te-editor-manual[data-mode="manual"] .te-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-6) var(--space-4);padding:var(--space-6) var(--space-4) var(--space-4)}',
  'form.te-editor-manual[data-mode="manual"] .te-placement{margin-top:var(--space-0);padding-bottom:var(--space-0);border-bottom:var(--space-0) solid var(--divider)}',
  // The engagement instruction is plain helper text on the field background,
  // comfortably wrapped beneath its selector with only a small top gap; the
  // escaped client name is the only emphasized part and the setup link stays
  // underlined so it remains identifiable within the sentence.
  'form.te-editor-manual[data-mode="manual"] .te-prerequisite{margin:var(--space-1) var(--space-0) var(--space-0);padding:var(--space-0);background:var(--surface);color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-normal);line-height:var(--line-height);text-wrap:balance;overflow-wrap:anywhere}',
  'form.te-editor-manual[data-mode="manual"] .te-prerequisite strong{color:var(--text);font-weight:var(--weight-semibold)}',
  'form.te-editor-manual[data-mode="manual"] .te-prerequisite a{color:var(--muted);text-decoration:underline;text-underline-offset:0.15em}',
  'form.te-editor-manual[data-mode="manual"] .te-calc,form.te-editor-manual[data-mode="manual"] .te-amount{padding:var(--space-4)}',
  'form.te-editor-manual[data-mode="manual"] .te-conversion{justify-content:space-between;padding:var(--space-3) var(--space-4) var(--space-2);color:var(--info-text);background:var(--info-bg);border-radius:var(--radius-control)}',
  'form.te-editor-manual[data-mode="manual"] .te-conversion b{display:block;font-size:var(--size-md);line-height:1.5;letter-spacing:var(--tracking-heading)}',
  'form.te-editor-manual[data-mode="manual"] .te-conversion .ico{width:18px;height:18px}',
  'form.te-editor-manual[data-mode="manual"] .te-calc>.te-hint{margin-top:var(--space-2);color:var(--muted)}',
  // A scriptless correction keeps the server's submitted figures together in
  // one quiet inset, visually apart from the editable rate control and the
  // current source below it. Live initialization takes the calculation over and
  // removes the historical grouping.
  'form.te-editor-manual[data-mode="manual"] .te-submitted{margin:var(--space-3) var(--space-0) var(--space-0);padding:var(--space-3);border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--soft);font-size:var(--size-sm);min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-submitted-title{margin:var(--space-0);font-weight:var(--weight-bold);color:var(--text)}',
  'form.te-editor-manual[data-mode="manual"] .te-submitted-note{margin:var(--space-1) var(--space-0) var(--space-2);color:var(--muted)}',
  'form.te-editor-manual[data-mode="manual"] .te-submitted-figures{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:var(--space-1) var(--space-3);margin:var(--space-0);min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-submitted-figures>dt{color:var(--muted);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}',
  'form.te-editor-manual[data-mode="manual"] .te-submitted-figures>dd{margin:var(--space-0);color:var(--text);font-variant-numeric:tabular-nums;min-width:0;overflow-wrap:anywhere}',
  'form.te-editor-manual[data-mode="manual"][data-live="true"] .te-submitted{display:none}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-block{display:flex;flex-direction:column;gap:var(--space-1);margin-top:var(--space-6);min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-control-rate{position:relative;flex-wrap:nowrap}',
  'form.te-editor-manual[data-mode="manual"] .te-currency{position:absolute;left:14px;pointer-events:none;color:var(--muted);font-size:var(--size-base)}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-block input{min-height:44px;width:100%;min-width:0;flex:1 1 auto;padding:var(--space-2) var(--space-3) var(--space-2) var(--space-8);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text);font-variant-numeric:tabular-nums}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-block input[aria-invalid=true]{border-color:var(--danger-text)}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-source{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-4) 0 var(--space-3);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-source .ico{width:16px;height:16px;flex:0 0 auto;margin-top:var(--space-1)}',
  'form.te-editor-manual[data-mode="manual"] .te-source{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}',
  'form.te-editor-manual[data-mode="manual"] .te-source .source-title{display:block;font-weight:var(--weight-bold)}',
  'form.te-editor-manual[data-mode="manual"] .te-source .source-owner{display:block;font-size:var(--size-sm)}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-head{display:flex;align-items:baseline;justify-content:space-between;gap:var(--space-3);flex-wrap:wrap;min-width:0}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-head .te-reset{min-height:36px}',
  'form.te-editor-manual[data-mode="manual"] .te-ref,form.te-editor-manual[data-mode="manual"] .te-choose,form.te-editor-manual[data-mode="manual"] .te-other,form.te-editor-manual[data-mode="manual"] .te-setup,form.te-editor-manual[data-mode="manual"] .te-help{display:none}',
  'form.te-editor-manual[data-mode="manual"] .te-live-source,form.te-editor-manual[data-mode="manual"] .te-live-help{display:none}',
  'form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-ref,form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-choose,form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-other,form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-setup,form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-help{display:none}',
  'form.te-editor-manual[data-mode="manual"][data-live=true] .te-source .te-live-source{display:block}',
  'form.te-editor-manual[data-mode="manual"][data-live=true] .te-rate-help .te-live-help{display:inline}',
  'form.te-editor-manual[data-mode="manual"] .te-rate-help{margin-top:var(--space-2);line-height:1.45}',
  'form.te-editor-manual[data-mode="manual"] .te-amount{border-block:1px solid var(--divider);font-size:var(--size-sm);color:var(--muted);font-variant-numeric:tabular-nums}',
  'form.te-editor-manual[data-mode="manual"] .te-amount>div{align-items:center;justify-content:space-between;gap:var(--space-3);min-width:0;width:100%}',
  'form.te-editor-manual[data-mode="manual"] .te-amount>div.te-amount-neutral{display:flex}',
  'form.te-editor-manual[data-mode="manual"] .te-amount>div.te-amount-live{display:none}',
  'form.te-editor-manual[data-mode="manual"][data-live=true] .te-amount>div.te-amount-live{display:flex}',
  'form.te-editor-manual[data-mode="manual"][data-live=true] .te-amount>div.te-amount-neutral{display:none}',
  'form.te-editor-manual[data-mode="manual"] .te-amount strong{color:var(--text);font-size:var(--size-md);line-height:1.25}',
  'form.te-editor-manual[data-mode="manual"] .te-amount strong[data-state=unpriced],form.te-editor-manual[data-mode="manual"] .te-amount-neutral strong{color:var(--muted)}',
  'form.te-editor-manual[data-mode="manual"] .te-commit{padding:var(--space-6) var(--space-4) var(--space-4);flex-direction:column;align-items:stretch;gap:var(--space-0)}',
  'form.te-editor-manual[data-mode="manual"] .te-commit :is(.action-primary,.action-secondary){width:100%;justify-content:center}',
  'form.te-editor-manual[data-mode="manual"] .te-commit .action-primary{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2)}',
  'form.te-editor-manual[data-mode="manual"] .te-commit .action-primary .ico{width:18px;height:18px;flex:0 0 auto}',
  'form.te-editor-manual[data-mode="manual"] .te-commit .action-secondary{margin:var(--space-4) 0 var(--space-3)}',
  'form.te-editor-manual[data-mode="manual"] .te-commit .te-hint{margin:var(--space-0)}',
  'form.te-editor-manual[data-mode="manual"] [data-field="description"]::placeholder{color:var(--muted)}',
  '@media (max-width:1240px){form.te-editor-manual[data-mode="manual"] .te-ledger{grid-template-columns:minmax(0,1fr) 315px;gap:var(--space-4)}form.te-editor-manual[data-mode="manual"]{padding:var(--space-3)}}',
  '@media (max-width:820px){form.te-editor-manual[data-mode="manual"] .te-ledger{grid-template-columns:minmax(0,1fr)}form.te-editor-manual[data-mode="manual"] .te-commit{padding-top:var(--space-4)}form.te-editor-manual[data-mode="manual"] .te-commit .action-secondary{margin-top:var(--space-3)}}',
  '@media (max-width:620px){form.te-editor-manual[data-mode="manual"] .te-placement,form.te-editor-manual[data-mode="manual"] .te-fields{grid-template-columns:minmax(0,1fr);padding-inline:var(--space-3);gap:var(--space-4)}form.te-editor-manual[data-mode="manual"] .te-pane-title{padding:var(--space-3)}}',
  // The saved manual editors (the full saved-entry form and the compact review
  // dialog) reuse the Log time dollar field, source inset and help treatment.
  '.te-editor-manual[data-saved-manual] .te-rate-block{margin-top:var(--space-0)}',
  '.te-editor-manual[data-saved-manual] .te-control-rate{position:relative;flex-wrap:nowrap}',
  '.te-editor-manual[data-saved-manual] .te-currency{position:absolute;left:14px;pointer-events:none;color:var(--muted);font-size:var(--size-base)}',
  '.te-editor-manual[data-saved-manual] .te-rate-block input{min-height:44px;width:100%;min-width:0;flex:1 1 auto;padding:var(--space-2) var(--space-3) var(--space-2) var(--space-8);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text);font-variant-numeric:tabular-nums}',
  '.te-editor-manual[data-saved-manual] .te-rate-block input[aria-invalid=true]{border-color:var(--danger-text)}',
  '.te-editor-manual[data-saved-manual] .te-rate-source{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-4) 0 var(--space-3);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);min-width:0}',
  '.te-editor-manual[data-saved-manual] .te-rate-source .ico{width:16px;height:16px;flex:0 0 auto;margin-top:var(--space-1)}',
  '.te-editor-manual[data-saved-manual] .te-source{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}',
  '.te-editor-manual[data-saved-manual] .te-source .source-title{display:block;font-weight:var(--weight-bold)}',
  '.te-editor-manual[data-saved-manual] .te-source .source-owner{display:block;font-size:var(--size-sm)}',
  '.te-editor-manual[data-saved-manual] .te-rate-help{margin-top:var(--space-2);line-height:1.45}',
  '.te-editor-manual[data-saved-manual] .te-rate-block .te-optional{color:var(--muted)}',
];

export const INVOICE_PANEL_STYLES = [
  ".inv-layout{display:flex;flex-direction:column;gap:var(--space-4);min-width:0;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}",
  ".inv-period{padding:var(--space-4);min-width:0}",
  // The composed invoice period form spans its scoped column instead of the generic 32 rem form cap, on the initial and reviewed pages alike.
  ".inv-layout form[data-form],[data-invoice-page] form[data-form],[data-invoice-review] form[data-form]{max-width:none;width:100%}",
  ".inv-period-fields{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) auto;align-items:end;gap:var(--space-4);min-width:0}",
  ".inv-field{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  ".inv-label{font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".inv-control{display:flex;align-items:center;gap:var(--space-2);min-width:0;flex-wrap:wrap}",
  ".inv-field input{min-height:44px;width:100%;min-width:0;flex:1 1 auto;padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".inv-field input[aria-invalid=true]{border-color:var(--danger-text)}",
  ".inv-field-error{margin:var(--space-1) var(--space-0) var(--space-0);color:var(--danger-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".inv-number-group{display:flex;align-items:center;gap:var(--space-1);min-width:0;width:100%}",
  ".inv-prefix{display:inline-flex;align-items:center;min-height:44px;padding:var(--space-0) var(--space-2);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-weight:var(--weight-bold);flex:0 0 auto;min-width:0;overflow-wrap:anywhere}",
  ".inv-period button[type=submit]{display:inline-flex;align-items:center;gap:var(--space-2);margin-top:var(--space-0);min-height:44px;padding:var(--space-2) var(--space-4);border:1px solid var(--accent);border-radius:var(--radius-control);background:var(--accent);color:var(--on-accent);font:inherit;font-weight:var(--weight-semibold);cursor:pointer}",
  ".inv-period button[type=submit] .ico{width:16px;height:16px}",
  // At phone width the number group spans the date pair above the full-width submit action, so the two dated controls sit side by side in one row. The paired grid starts both date fields from the same top edge, so a correction beneath one date expands only that field and the row above the action still holds both inputs level.
  // The paired-date layout serves the phone and the narrow desktop after the rail appears: Chromium measured 81.5 px usable dates at 901 px in the four-column grid and 110 px from 995 px up, so the interval ends at 1000 px where the four-column grid is readable again.
  "@media (max-width:760px),(min-width:901px) and (max-width:1000px){.inv-period-fields{grid-template-columns:minmax(0,1fr) minmax(0,1fr);align-items:start;gap:var(--space-2);row-gap:var(--space-3)}.inv-period-fields .inv-number,.inv-period-fields button[type=submit]{grid-column:1 / -1}.inv-period-fields button[type=submit]{justify-content:center}}",
  ".inv-prerequisite{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);margin:var(--space-0);padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);background:var(--warning-bg);color:var(--warning-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".inv-prerequisite .ico{width:16px;height:16px;flex:0 0 auto}",
  ".inv-prerequisite>span{flex:1 1 12ch;min-width:0;overflow-wrap:anywhere}",
  ".inv-prerequisite>a{flex:0 0 auto;display:inline-flex;align-items:center;gap:var(--space-2);min-height:44px;padding:var(--space-2) var(--space-4);font-weight:var(--weight-semibold)}",
  ".inv-guidance{margin:var(--space-0);padding:var(--space-4);color:var(--muted);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  // A disabled action reads as inactive through the theme's own quiet pair rather than any transparency effect.
  ".inv-disabled,.inv-mark-trigger:disabled,.inv-period button[type=submit]:disabled{cursor:not-allowed;background:var(--surface-muted);border-color:var(--divider);color:var(--muted)}",
  // At the narrowest widths the prerequisite's settings action takes the row beneath its explanation, so neither is squeezed.
  "@media (max-width:420px){.inv-prerequisite>a{flex:1 1 100%;justify-content:center}}",
  ".inv-ledger{display:grid;grid-template-columns:minmax(0,2fr) minmax(315px,1fr);gap:var(--space-6);align-items:start;min-width:0}",
  ".inv-panel,.inv-estimate,.inv-locked{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);min-width:0;padding:var(--space-0)}",
  ".inv-pane-title{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-width:0}",
  ".inv-pane-title h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-md);min-width:0;overflow-wrap:anywhere}",
  ".inv-pane-title h2 .ico{width:18px;height:18px;color:var(--info-text);flex:0 0 auto}",
  ".inv-scope{margin:var(--space-0);padding:var(--space-2) var(--space-4);border-bottom:1px solid var(--divider);color:var(--muted);font-size:var(--size-sm);overflow-wrap:anywhere}",
  ".inv-memo{margin:var(--space-0);padding:var(--space-4);font-family:var(--font-mono);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;background:var(--soft);color:var(--text)}",
  ".inv-help{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-0);padding:var(--space-3) var(--space-4);border-top:1px solid var(--divider);color:var(--muted);font-size:var(--size-sm);line-height:var(--line-height)}",
  ".inv-help .ico{width:16px;height:16px;flex:0 0 auto;color:var(--success-text)}",
  ".inv-sum{display:flex;flex-direction:column;gap:var(--space-1);padding:var(--space-4);border-bottom:1px solid var(--divider)}",
  ".inv-sum strong{font-size:var(--size-lg);font-weight:var(--weight-bold);line-height:var(--line-height-tight)}",
  ".inv-sub{margin:var(--space-0);color:var(--muted);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".inv-subtotals{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".inv-subtotal{display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);min-width:0}",
  ".inv-subtotal>div{min-width:0}",
  ".inv-subtotal b{overflow-wrap:anywhere}",
  ".inv-commit{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-2);padding:var(--space-4)}",
  ".inv-mark-trigger{display:inline-flex;align-items:center;gap:var(--space-2);margin-top:var(--space-0);min-height:44px;padding:var(--space-2) var(--space-4);border:1px solid var(--accent);border-radius:var(--radius-control);background:var(--accent);color:var(--on-accent);font:inherit;font-weight:var(--weight-semibold);cursor:pointer}",
  ".inv-mark-trigger .ico{width:16px;height:16px}",
  ".inv-dialog{width:min(490px,calc(100% - 28px));max-height:92dvh;overflow:auto;padding:var(--space-0);border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text)}",
  ".inv-dialog::backdrop{background:var(--nav)}",
  ".inv-dialog .inv-pane-title{padding:var(--space-3) var(--space-4)}",
  ".inv-pop-body{display:flex;flex-direction:column;gap:var(--space-3);padding:var(--space-4);min-width:0}",
  ".inv-pop-body p{margin:var(--space-0);overflow-wrap:anywhere}",
  ".inv-pop-actions{display:flex;align-items:center;justify-content:flex-end;gap:var(--space-3);flex-wrap:wrap}",
  ".inv-callout{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-0);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".inv-callout .ico{margin-top:var(--space-1);width:16px;height:16px;flex:0 0 auto}",
  ".inv-locked-list,.inv-unpriced-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  ".inv-locked-item{display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);padding:var(--space-3) var(--space-0);border-top:1px solid var(--divider);min-width:0}",
  ".inv-locked-item>div{min-width:0}",
  ".inv-locked-item b{overflow-wrap:anywhere}",
  ".inv-clear-form{margin:var(--space-0);max-width:none;width:auto;flex:0 0 auto;padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--space-0);background:var(--surface)}",
  ".inv-clear-form button[type=submit]{margin-top:var(--space-0);min-height:32px;min-width:0;padding:var(--space-1) var(--space-2);border:var(--space-0) solid var(--divider);background:var(--surface);color:var(--link);font:inherit;font-size:var(--size-sm);font-weight:var(--weight-semibold);text-decoration:underline}",
  ".inv-clear-form button[type=submit]:hover{background:var(--surface-muted)}",
  // The locked-result popover reuses the invoice dialog vocabulary: a centred
  // scrollable surface over a subdued backdrop, a compact header, separated
  // rows and a right-aligned Done footer.
  ".inv-locked-result{max-width:min(490px,calc(100% - 28px));width:min(490px,calc(100% - 28px))}",
  ".inv-locked-result::backdrop{background:var(--nav)}",
  ".inv-locked-result .inv-pane-title h2{overflow-wrap:anywhere}",
  ".inv-locked-result .inv-pane-title .te-xbtn{margin-left:auto}",
  ".inv-locked-result .inv-pop-actions{margin-top:var(--space-1);padding:var(--space-3) var(--space-4);border-top:1px solid var(--divider)}",
  ".inv-opener{display:inline-flex;align-items:center;flex-wrap:wrap;gap:var(--space-2);margin-top:var(--space-0);overflow-wrap:anywhere;text-align:left}",
  ".inv-opener b{overflow-wrap:anywhere}",
  ".inv-opener .ico{width:16px;height:16px;flex:0 0 auto}",
  ".inv-opener-count{margin-left:auto;color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-normal)}",
  ".inv-unpriced-list li{padding:var(--space-1) var(--space-0)}",
  "@media (max-width:1000px){.inv-ledger{grid-template-columns:minmax(0,1fr)}}",
  // Below the phone breakpoint the paired dates stack into one column again.
  "@media (max-width:380px){.inv-period-fields{grid-template-columns:minmax(0,1fr)}}",
];

export const TIME_COMPONENT_STYLES = [
  ".tw-panel{padding:var(--space-0);overflow:clip;min-width:0}",
  ".tw-top{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-3);padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);min-width:0}",
  ".tw-top h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-md);min-width:0;overflow-wrap:anywhere}",
  ".tw-top h2 .ico{width:20px;height:20px;color:var(--info-text)}",
  ".tw-range{font-size:var(--size-sm);color:var(--muted)}",
  ".tw-sub{font-size:var(--size-sm);color:var(--muted)}",
  ".tw-top>.tw-sub{margin-left:auto}",
  ".tw-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);margin-left:auto;min-width:0}",
  ".tw-actions>a,.tw-review>a{display:inline-flex;align-items:center;gap:var(--space-2);min-height:32px;min-width:24px;color:var(--text);text-decoration:none;overflow-wrap:anywhere}",
  ".tw-actions>a{color:var(--accent);font-size:var(--size-sm);font-weight:var(--weight-semibold)}",
  ".tw-actions>a>.ico,.tw-review>a>.ico{width:16px;height:16px;color:var(--muted)}",
  ".tw-review{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  ".tw-review>a>strong{margin-left:auto;color:var(--text);font-variant-numeric:tabular-nums}",
  ".tw-review>a>.ico:last-child{margin-left:var(--space-2)}",
  ".tw-review>a.tw-preview,.tw-review>a.tw-preview>.ico{color:var(--accent);font-weight:var(--weight-semibold)}",
  ".tw-review>a.tw-preview>.ico:last-child{margin-left:auto}",
  ".tw-link-button,.tw-trigger{display:inline-flex;align-items:center;gap:var(--space-1);min-height:32px;margin-top:var(--space-0);padding:var(--space-1) var(--space-2);border:var(--space-0) solid var(--divider);border-radius:var(--radius-control);background:var(--surface);color:var(--accent);font-family:var(--font-sans);font-size:var(--size-sm);font-weight:var(--weight-semibold);text-decoration:none;cursor:pointer}",
  ".tw-link-button{padding:var(--space-0)}",
  ".tw-link-button .ico{width:16px;height:16px;color:var(--info-text)}",
  ".tw-plain{color:var(--text)}",
  ".tw-trigger .ico,.tw-link-button .ico{width:16px;height:16px}",
  ".tw-trigger:hover,.tw-link-button:hover{background:var(--surface-muted)}",
  ".tw-data{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.55fr) minmax(0,1.14fr);align-items:center;gap:var(--space-0);padding:var(--space-3) var(--space-0);font-size:var(--size-sm);color:var(--muted);min-width:0}",
  ".tw-data>*{padding-inline:var(--space-4);min-width:0}",
  ".tw-data>:not(:first-child){border-left:1px solid var(--divider)}",
  ".tw-metrics{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  ".tw-value{display:flex;align-items:baseline;gap:var(--space-2);flex-wrap:wrap;min-width:0}",
  ".tw-value strong{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);color:var(--text);font-variant-numeric:tabular-nums}",
  ".tw-value span{font-size:var(--size-sm);color:var(--muted)}",
  ".tw-progress{position:relative;height:8px;border-radius:var(--radius-pill);background:var(--surface-muted);margin:var(--space-1) var(--space-0)}",
  ".tw-progress>span{display:block;height:100%;max-width:100%;border-radius:var(--radius-pill);background:var(--accent)}",
  ".tw-progress::after{content:\"\";position:absolute;right:0;top:-3px;bottom:-3px;width:2px;border-radius:2px;background:var(--muted)}",
  ".tw-billable{margin:var(--space-0);font-size:var(--size-sm);color:var(--muted)}",
  ".tw-billable b{color:var(--text)}",
  ".tw-days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:var(--space-1);list-style:none;margin:var(--space-0);padding:var(--space-0);min-width:0}",
  ".tw-day{display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:var(--space-1);height:96px;min-width:0;font-size:var(--size-xs);line-height:1.1rem;color:var(--muted)}",
  ".tw-day-hours{font-weight:var(--weight-semibold);color:var(--text);font-variant-numeric:tabular-nums}",
  ".tw-day[data-zero=true] .tw-day-hours{color:var(--muted)}",
  ".tw-plot{display:flex;align-items:flex-end;justify-content:center;flex:1 1 auto;width:100%;min-height:0;min-width:0}",
  ".tw-day[data-zero=true] .tw-plot{flex:0 0 2px}",
  ".tw-bar{display:block;width:68%;max-width:36px;min-height:2px;border-radius:4px 4px 1px 1px;background:var(--info-line)}",
  ".tw-day[aria-current=date] .tw-day-hours,.tw-day[aria-current=date] time{color:var(--accent)}",
  ".tw-day[aria-current=date] time{font-weight:var(--weight-bold)}",
  ".tw-day[aria-current=date] .tw-bar{background:var(--accent)}",
  ".tw-day[data-zero=true] .tw-bar{background:var(--divider)}",
  ".tw-dialog{width:min(490px,calc(100% - 28px));max-height:92dvh;overflow:auto}",
  ".tw-form{margin:var(--space-0);padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:0;background:var(--surface);color:var(--text);max-width:none}",
  ".tw-pop-body{display:flex;flex-direction:column;gap:var(--space-3);padding:var(--space-4);min-width:0}",
  ".tw-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-3);min-width:0}",
  ".tw-field{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  ".tw-field.tw-wide{grid-column:1/-1}",
  ".tw-label{font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".tw-field input,.tw-field select{min-height:44px;width:100%;min-width:0;padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".tw-field-error{margin:var(--space-0);color:var(--danger-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".tw-placement-hook .te-placement{padding:var(--space-3);border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--soft)}",
  ".tw-placement-hook .timer-source{display:flex;align-items:flex-start;gap:var(--space-2);grid-column:1/-1;margin:var(--space-3) var(--space-0) var(--space-0);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);min-width:0;overflow-wrap:anywhere}",
  ".tw-placement-hook .timer-source .ico{width:16px;height:16px;flex:0 0 auto;margin-top:var(--space-1)}",
  ".tw-placement-hook .timer-source-text{min-width:0;overflow-wrap:anywhere}",
  ".tw-placement-hook .timer-source [data-timer-rate-price]{font-weight:var(--weight-bold)}",
  ".tw-placement-hook .timer-source[data-timer-rate=unresolved] .ico{color:var(--muted)}",
  ".tw-callout{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-0);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:var(--line-height);overflow-wrap:anywhere}",
  ".tw-callout .ico{margin-top:var(--space-1);width:16px;height:16px;flex:0 0 auto}",
  ".tw-example{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);margin:var(--space-0);font-size:var(--size-sm);color:var(--muted);overflow-wrap:anywhere}",
  ".tw-prefix{flex:0 1 11rem;min-width:6rem;min-height:40px;padding:var(--space-1) var(--space-2);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".tw-preview-who{margin:var(--space-0);font-weight:var(--weight-semibold);color:var(--text);overflow-wrap:anywhere}",
  ".tw-stack{display:flex;flex-direction:column;gap:var(--space-2);min-width:0}",
  ".tw-stack .action-primary,.tw-stack .action-secondary{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);width:100%;min-height:44px;margin-top:var(--space-0)}",
  ".tw-actions-bar{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--space-2);border-top:1px solid var(--divider);padding:var(--space-3) var(--space-4)}",
  ".tw-actions-bar .action-primary,.tw-actions-bar .action-secondary{display:inline-flex;align-items:center;gap:var(--space-1);margin-top:var(--space-0)}",
  "@media (max-width:1140px){.tw-data{grid-template-columns:minmax(0,1fr) minmax(0,1.35fr) minmax(0,1.18fr)}.tw-data>*{padding-inline:var(--space-3)}}",
  "@media (max-width:810px){.tw-data{grid-template-columns:minmax(0,1fr) minmax(0,1.35fr)}.tw-data>:last-child{border-left:var(--space-0) solid var(--divider);border-top:1px solid var(--divider);grid-column:1/-1;padding-block:var(--space-2)}}",
  "@media (max-width:580px){.tw-top{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-1) var(--space-2);padding:var(--space-3)}.tw-top h2{grid-column:1;grid-row:1}.tw-range{grid-column:1;grid-row:2;font-size:var(--size-xs)}.tw-top>.tw-actions,.tw-top>.tw-sub{grid-column:2;grid-row:1/3;margin-left:var(--space-0);align-self:center;text-align:right}.tw-actions{gap:var(--space-1) var(--space-3)}.tw-data{grid-template-columns:minmax(0,1fr);gap:var(--space-3) var(--space-0);padding:var(--space-3)}.tw-data>*{padding-inline:var(--space-0)}.tw-data>:not(:first-child){border-left:var(--space-0) solid var(--divider)}.tw-days{border-block:var(--space-0) solid var(--divider);gap:var(--space-1)}.tw-metrics{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:var(--space-1) var(--space-2)}.tw-value strong{font-size:var(--size-xl)}.tw-progress{grid-column:1/-1;grid-row:2}.tw-billable{grid-column:2;grid-row:1;text-align:right}.tw-review{gap:var(--space-1);border-top:1px solid var(--divider);padding-top:var(--space-2)}.tw-review>a{min-height:36px;font-size:var(--size-sm)}.tw-fields{grid-template-columns:minmax(0,1fr)}}",
  // The Time ledger: heading actions, the wide Drafts/Unbilled column beside the
  // narrower This week by day column, day tiles, count chip, clock warning,
  // subtotal bands, disclosure states, the shared dialogs and the fragment
  // presentation a stopped timer draft opens by. Every colour is a theme token.
  ".tl-titlebar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2) var(--space-3);min-width:0;margin-bottom:var(--space-4)}",
  ".tl-titlebar h1{margin:var(--space-0)}",
  ".tl-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);min-width:0}",
  ".tl-log-time{display:inline-flex;align-items:center;gap:var(--space-1);min-height:44px;padding:var(--space-2) var(--space-4);border-radius:var(--radius-control);background:var(--accent);color:var(--on-accent);font:inherit;font-weight:var(--weight-semibold);cursor:pointer}",
  ".tl-log-time .ico{width:16px;height:16px}",
  ".tl-log-time:hover{background:var(--surface-muted);color:var(--accent)}",
  ".tl-layout{display:grid;grid-template-columns:minmax(0,2fr) minmax(315px,1fr);gap:var(--space-6);align-items:start;margin-top:var(--space-4);min-width:0}",
  ".tl-column{display:flex;flex-direction:column;gap:var(--space-4);min-width:0}",
  ".tl-panel,.panel.tl-panel{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);min-width:0;overflow:clip}",
  ".tl-pane-title{display:flex;align-items:center;gap:var(--space-2);border-bottom:1px solid var(--divider);min-height:55px;padding:var(--space-3) var(--space-4);min-width:0}",
  ".tl-pane-title h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-md);min-width:0;overflow-wrap:anywhere}",
  ".tl-pane-title h2 .ico{width:20px;height:20px;color:var(--info-text);flex:0 0 auto}",
  ".tl-count{border-radius:var(--radius-badge);background:var(--info-bg);color:var(--info-text);font-weight:var(--weight-bold);padding:var(--space-0) var(--space-2);font-size:var(--size-xs);font-variant-numeric:tabular-nums}",
  ".tl-time-link{display:inline-flex;align-items:center;gap:var(--space-1);margin-left:auto;min-height:26px;color:var(--link);font-size:var(--size-xs);font-weight:var(--weight-bold);text-decoration:none}",
  ".tl-time-link .ico{width:15px;height:15px}",
  ".tl-scope-note{margin:var(--space-0);padding:var(--space-3) var(--space-4);color:var(--muted);font-size:var(--size-xs)}",
  ".tl-empty{margin:var(--space-0);padding:var(--space-4)}",
  ".tl-line{display:flex;align-items:center;gap:var(--space-4);padding:var(--space-3) var(--space-4);min-width:0}",
  ".tl-line+.tl-line{border-top:1px solid var(--divider)}",
  ".tl-daybox{display:grid;place-content:center;flex:0 0 auto;width:44px;height:44px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);text-align:center}",
  ".tl-daybox small{color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-bold);letter-spacing:.06em}",
  ".tl-line-text{flex:1;min-width:0;overflow-wrap:anywhere}",
  ".tl-line-text h3,.tl-line-text b{display:block;margin:var(--space-0);font-size:var(--size-base);letter-spacing:var(--tracking-heading);line-height:var(--line-height-badge)}",
  ".tl-line-text p{margin:var(--space-1) var(--space-0) var(--space-0);color:var(--muted);font-size:var(--size-xs);display:block}",
  ".tl-num{flex:0 0 auto;text-align:right;font-size:var(--size-sm);font-variant-numeric:tabular-nums}",
  ".tl-num b{display:block}",
  ".tl-num small{display:block;color:var(--muted);font-size:var(--size-xs)}",
  ".tl-flag{display:flex;align-items:center;gap:var(--space-1);margin-top:var(--space-1);color:var(--warning-text);font-size:var(--size-xs);font-weight:var(--weight-bold)}",
  ".tl-flag .ico{width:15px;height:15px;flex:0 0 auto}",
  ".tl-line>.soft-btn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-height:36px;padding:var(--space-2) var(--space-3);border:1px solid var(--info-line);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);font-weight:var(--weight-bold);text-decoration:none;cursor:pointer}",
  ".tl-client-band,.tl-total{display:flex;align-items:center;gap:var(--space-2);background:var(--surface-muted);padding:var(--space-2) var(--space-4);border-top:1px solid var(--divider);border-bottom:1px solid var(--divider);font-size:var(--size-sm);min-width:0}",
  ".tl-client-band h3{flex:1;margin:var(--space-0);min-width:0;font-size:var(--size-sm);overflow-wrap:anywhere}",
  ".tl-client-band h3 a{color:var(--text);text-decoration:none}",
  ".tl-client-tile{display:grid;place-items:center;flex:0 0 auto;width:30px;height:30px;border-radius:var(--radius-control);background:var(--surface);color:var(--info-text);font-size:var(--size-xs);font-weight:var(--weight-bold)}",
  ".tl-client-band strong,.tl-bill>b,.tl-total strong:last-child{flex:0 0 auto;width:74px;text-align:right;font-variant-numeric:tabular-nums}",
  ".tl-bill{padding:var(--space-3) var(--space-2) var(--space-3) var(--space-4);font-size:var(--size-sm);gap:var(--space-3)}",
  ".tl-bill>span{flex:0 0 auto;font-variant-numeric:tabular-nums}",
  ".tl-bill [data-state=unpriced],.tl-client-band [data-state=unpriced],.tl-total [data-state=unpriced]{color:var(--muted);font-weight:var(--weight-semibold)}",
  ".tl-xbtn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-width:32px;min-height:32px;padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--radius-control);background:var(--surface);color:var(--muted);cursor:pointer}",
  ".tl-xbtn:hover{background:var(--soft)}",
  ".tl-xbtn .ico{width:16px;height:16px}",
  ".tl-total{border-bottom:var(--space-0) solid var(--divider);border-radius:0 0 var(--radius-panel) var(--radius-panel);padding-block:var(--space-3);font-size:var(--size-base)}",
  ".tl-total strong:first-child{margin-right:auto}",
  ".tl-days details,.tl-empty-day{display:flex;align-items:center;gap:var(--space-2);padding:var(--space-3) var(--space-4);font-size:var(--size-sm);min-width:0}",
  ".tl-days details+details,.tl-empty-day{border-top:1px solid var(--divider)}",
  ".tl-days summary{display:flex;align-items:center;gap:var(--space-2);font-weight:var(--weight-bold);min-height:44px;cursor:pointer;min-width:0;overflow-wrap:anywhere}",
  ".tl-days summary>span,.tl-empty-day>span{flex:1;min-width:0}",
  ".tl-days summary small,.tl-empty-day small{display:inline;margin-left:var(--space-2);color:var(--muted);font-weight:var(--weight-normal);font-size:var(--size-xs)}",
  ".tl-days b{margin-left:auto;flex:0 0 auto;font-variant-numeric:tabular-nums}",
  ".tl-days summary .ico{flex:0 0 auto;width:16px;height:16px;color:var(--muted)}",
  ".tl-days details[open] summary .ico{transform:rotate(180deg)}",
  ".tl-today summary{color:var(--info-text);background:var(--info-bg)}",
  ".tl-empty-day{color:var(--muted)}",
  ".tl-day-entry{display:flex;align-items:baseline;gap:var(--space-2);width:100%;padding:var(--space-3) var(--space-0);border-top:1px solid var(--divider);text-align:left;font:inherit;font-size:var(--size-sm);font-weight:var(--weight-bold);color:var(--text);cursor:pointer}",
  ".tl-day-entry:hover{color:var(--accent)}",
  ".tl-day-entry>span{flex:1;min-width:0;overflow-wrap:anywhere}",
  ".tl-day-entry small{display:block;margin-top:var(--space-1);color:var(--muted);font-weight:var(--weight-normal);font-size:var(--size-xs)}",
  ".tl-locked-note{display:flex;align-items:center;gap:var(--space-1);color:var(--muted);font-weight:var(--weight-semibold)}",
  ".tl-locked-note .ico{width:14px;height:14px;flex:0 0 auto}",
  ".tl-manual-dialog{width:min(820px,calc(100% - 24px))}",
  ".tl-manual-dialog .te-pop-body{padding:var(--space-4)}",
  ".tl-manual-dialog .te-ledger{grid-template-columns:minmax(0,1fr)}",
  ".tl-manual-dialog .te-editor{gap:var(--space-3)}",
  ".te-fragment{display:none}",
  ".te-fragment:target{display:block;position:absolute;left:var(--space-0);right:var(--space-0);margin:var(--space-4) auto;z-index:60;width:min(490px,calc(100% - 28px));max-height:92dvh;overflow:auto;border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text)}",
  "@media (min-width:1026px) and (max-width:1140px),(max-width:900px){.tl-layout{grid-template-columns:minmax(0,1fr)}}",
  "@media (max-width:760px){.tl-line{gap:var(--space-2)}.tl-draft{display:grid;grid-template-columns:40px minmax(0,1fr) auto;gap:var(--space-2) var(--space-3);padding:var(--space-3)}.tl-draft .tl-line-text{grid-column:2/-1}.tl-draft .tl-num{grid-column:2;text-align:left}.tl-daybox{width:40px;height:42px}.tl-client-band,.tl-total{padding-inline:var(--space-3);gap:var(--space-2)}.tl-client-band strong,.tl-bill>b,.tl-total strong:last-child{width:55px}.tl-bill{padding-inline:var(--space-3) var(--space-1)}.tl-days details,.tl-empty-day{padding-inline:var(--space-3)}.tl-pane-title{padding-inline:var(--space-3);gap:var(--space-2)}.tl-pane-title h2{font-size:var(--size-base)}.tl-manual-dialog .te-fields{grid-template-columns:minmax(0,1fr)}}",
];

export const UI_STYLE = [
  // Tokens. The light palette is defined exactly once, here.
  ":root{color-scheme:light;--font-sans:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;--font-heading:Inter,var(--font-sans);--size-xs:.8125rem;--size-sm:.875rem;--size-base:1rem;--size-md:1.25rem;--size-lg:1.5rem;--size-xl:2rem;--size-h1-phone:1.75rem;--size-h1-client:2.5625rem;--weight-normal:400;--weight-semibold:600;--weight-bold:700;--line-height:1.5;--line-height-tight:1.2;--line-height-badge:1.4;--tracking-heading:-.025em;--space-0:0;--space-1:.25rem;--space-2:.5rem;--space-3:.75rem;--space-4:1rem;--space-6:1.5rem;--space-8:2rem;--space-12:3rem;--prose-measure:70ch;--radius-control:.5rem;--radius-panel:.75rem;--radius-badge:.3125rem;--radius-pill:999px;--ground:#f5f6fa;--surface:#ffffff;--surface-muted:#eef0f6;--soft:#f7f8fb;--text:#192239;--muted:#59647a;--border:#767f96;--control-border:#767f96;--divider:#dfe2eb;--accent:#4559ce;--on-accent:#ffffff;--focus:#3b4fd0;--link:#4559ce;--visited:#664697;--info-bg:#e8edff;--info-text:#344fac;--info-line:#344fac;--success-bg:#e2f4e9;--success-text:#246946;--success-line:#246946;--warning-bg:#fff6dd;--warning-text:#885616;--warning-line:#885616;--danger-bg:#fbe8ec;--danger-text:#a73449;--danger-line:#a73449;--nav:#172034;--navtext:#c9d1e1;--navline:#303a50;--nav-control:#8b94a8;--nav-hover:#2c3850;--nav-current:#34476b;--on-nav:#ffffff;--focus-rail:#91a8ff;--dot-odd:#a99ee3;--dot-even:#65b4ac;--nav-caption:#a5b1c9;--featured:#27386b;--featured-line:#4a5b93;--featured-icon:#3c4e86;--client-initial-bg:#e5e7ff;--client-initial-text:#384b91;--shadow-masthead:0 2px 5px rgba(33,43,71,.035)}",
  // The dark theme resets the native scheme and overrides the same colour
  // properties and the one shadow, once.
  "@media (prefers-color-scheme:dark){:root{color-scheme:dark;--ground:#101521;--surface:#1b2131;--surface-muted:#283144;--soft:#1e2637;--text:#f1f2fa;--muted:#b0b9cc;--border:#8b94a8;--control-border:#8b94a8;--divider:#364056;--accent:#b1bcff;--on-accent:#101521;--focus:#ffd479;--link:#b1bcff;--visited:#dac2ff;--info-bg:#293857;--info-text:#b3c7ff;--info-line:#b3c7ff;--success-bg:#213d33;--success-text:#9ce1b9;--success-line:#9ce1b9;--warning-bg:#2e2410;--warning-text:#f4cb86;--warning-line:#f4cb86;--danger-bg:#452c38;--danger-text:#ffadba;--danger-line:#ffadba;--nav:#101626;--navtext:#c9d1e1;--navline:#323a50;--nav-control:#8b94a8;--nav-hover:#1f2a40;--nav-current:#26314a;--on-nav:#ffffff;--focus-rail:#91a8ff;--dot-odd:#a99ee3;--dot-even:#65b4ac;--nav-caption:#a5b1c9;--featured:#27386b;--featured-line:#4a5b93;--featured-icon:#3c4e86;--client-initial-bg:#e5e7ff;--client-initial-text:#384b91;--shadow-masthead:0 2px 5px rgba(0,0,0,.24)}}",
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
  // The phone grid closes the gap between the bar and the content, so the room
  // around a served page comes from one place: the content column's own top
  // inset added to main's, never a second header-sized band.
  ".layout{display:grid;grid-template-areas:'masthead' 'content';grid-template-columns:minmax(0,1fr);gap:var(--space-0) var(--space-0);padding:var(--space-0)}",
  // The masthead is the phone's navy bar: the Menu control, the linked wordmark
  // and New record share one row of the reference's roughly 63 px height, the
  // wordmark's column shrinking first and New record held to the trailing edge.
  ".masthead{grid-area:masthead;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-2);padding:var(--space-2) var(--space-3);background:var(--nav);color:var(--on-nav);border-bottom:1px solid var(--navline);box-shadow:var(--shadow-masthead);min-height:63px;min-width:0}",
  // The two-line brand: the reference's indigo mark beside a tight wordmark
  // over its quieter second line. The label is visible text, so the mark
  // itself stays decorative.
  ".brand{display:inline-flex;align-items:center;gap:var(--space-2);color:var(--text);text-decoration:none;min-width:0;flex:0 0 auto}",
  ".brand:link,.brand:visited{color:var(--text)}",
  ".brand:hover{color:var(--accent)}",
  // On the navy phone bar the wordmark takes the bar's own ink pair, and its
  // column is the one that gives way first so the three controls share a row.
  ".masthead .brand:is(:link,:visited){color:var(--on-nav)}",
  ".masthead .brand:hover{color:var(--on-nav);text-decoration:underline}",
  ".masthead .brand small{color:var(--navtext)}",
  ".masthead .brand.mobile-brand{flex:1 1 auto;min-width:0}",
  ".mark{width:34px;height:34px;flex:0 0 auto}",
  ".brand>span{font-family:var(--font-heading);font-size:var(--size-md);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);min-width:0;overflow-wrap:anywhere}",
  ".brand small{display:block;font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--muted);letter-spacing:var(--space-0)}",
  ".sidebar{display:none}",
  ".content{grid-area:content;min-width:0;padding:var(--space-0) var(--space-3)}",
  // One content inset: the shared main carries the 24 px under the bar that the
  // reference draws, and the client banner's own top margin is cleared there so
  // the two do not accumulate into a second header-sized band.
  ".content .client-header{margin-top:var(--space-0)}",
  ".phone-menu,.new-menu{margin:var(--space-0);flex:0 0 auto;min-width:0}",
  // The phone Menu is icon-only: its summary takes its name from `aria-label`,
  // so the control is a compact glyph at the leading edge rather than a labelled
  // button, and it keeps a 44 px target. Both summaries take the bar's ink on
  // the bar's own surface.
  ".phone-menu>summary{justify-content:center}",
  ".new-menu{margin-left:auto}",
  // The desktop Location is the phone Menu's sibling in the top bar: the phone
  // keeps one row of three controls and the 901 px query shows this copy, which
  // is where the desktop bar reads its landmark from.
  ".desktop-location{display:none}",
  // The decorative glyph keeps its reference proportions: 18 px by default,
  // 17 px on the rail, and never a shrinking flex item.
  ".ico{display:inline-block;width:18px;height:18px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round;vertical-align:middle}",
  ".nav-title{font-size:var(--size-xs);font-weight:var(--weight-bold);text-transform:uppercase;letter-spacing:.13em;color:var(--muted);margin:var(--space-4) var(--space-3) var(--space-2)}",
  // The client shortcuts are a visible, named block under one divider: their
  // heading is the same quiet caption as the Workspace one, and each compact
  // link carries a decorative dot painted in the current ink.
  ".client-shortcuts{border-top:1px solid var(--divider);padding-top:var(--space-2)}",
  ".client-shortcuts .nav-title{margin:var(--space-1) var(--space-3) var(--space-2)}",
  // The header disclosures read as the mockup's `.btn` and `.dropdown
  // summary`: one outlined surface, 8 px corners, 37 px minimum height, a
  // semibold 14 px label and the inset surface on hover.
  ".phone-menu>summary,.new-menu>summary{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);font-weight:var(--weight-semibold);font-size:var(--size-sm);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--nav-control);border-radius:var(--radius-control);background:transparent;color:var(--on-nav);min-width:44px;min-height:44px;overflow-wrap:anywhere}",
  ".phone-menu>summary:hover,.new-menu>summary:hover{background:var(--nav-hover);color:var(--on-nav)}",
  // The navy bar's own ring is a phone-only concern: at 900 px and below the
  // masthead is navy, so its summaries take the periwinkle that clears 3:1 on
  // navy. Above that width the masthead is a white surface and its controls
  // inherit the theme's `--focus` token instead.
  "@media (max-width:900px){.phone-menu>summary:focus-visible,.new-menu>summary:focus-visible{outline:3px solid var(--focus-rail);outline-offset:2px}}",
  ".phone-menu[open],.new-menu[open]{display:block;flex-basis:100%;min-width:0;max-width:100%}",
  // An opened panel takes the bar's own full row and expands in ordinary flow,
  // so a long stored name wraps inside the surface it sits on.
  // The opened panel takes the navy bar's own ink pair, so the ancestry, the
  // Workspace destinations, the shortcuts and Archived all read on the surface
  // they are actually painted on, in unvisited, visited, hover and focus states.
  "@media (max-width:900px){"+[
    ".phone-menu[open]>summary{justify-content:flex-start}",
    ".phone-menu[open] .location{padding:var(--space-2) var(--space-0) var(--space-1)}",
    ".phone-menu[open] .breadcrumb ol>li{color:var(--navtext)}",
    ".phone-menu[open] .breadcrumb :is(a:is(:link,:visited),[aria-current=page]){color:var(--on-nav)}",
    ".phone-menu[open] .breadcrumb a:hover,.phone-menu[open] .breadcrumb a:focus-visible{color:var(--on-nav);text-decoration:underline}",
    ".phone-menu[open] .breadcrumb li.crumb-sep{color:var(--nav-caption)}",
    ".phone-menu[open] .nav-title{color:var(--nav-caption)}",
    ".phone-menu[open] :is(.primary-nav,.archived-nav,.client-shortcuts) a:is(:link,:visited){color:var(--navtext)}",
    ".phone-menu[open] :is(.primary-nav,.archived-nav,.client-shortcuts) a:is(:hover,:focus-visible){background:var(--nav-hover);color:var(--on-nav)}",
    ".phone-menu[open] :is(.primary-nav,.archived-nav) a[aria-current=page]:is(:link,:visited){background:var(--nav-current);color:var(--on-nav)}",
    ".phone-menu[open] .client-shortcuts{border-top-color:var(--navline)}",
    // The open New record panel is painted on the same navy bar, so its
    // creation links and their visited, hover and focus states take the bar's
    // own ink pair and the raised navy hover fill.
    ".new-menu[open]>ul a:is(:link,:visited){color:var(--navtext)}",
    ".new-menu[open]>ul a:hover,.new-menu[open]>ul a:focus-visible{background:var(--nav-hover);color:var(--on-nav)}",
    ".new-menu[open]>summary{border-color:var(--nav-control)}",
  ].join("")+"}",
  ".primary-nav,.client-shortcuts{display:block;min-width:0;margin-top:var(--space-2)}",
  ".new-menu>ul,.primary-nav ul{list-style:none;margin:var(--space-1) var(--space-0) var(--space-0);padding:var(--space-0);min-width:0}",
  ".new-menu a,.client-shortcuts a,.primary-nav a{display:block;padding:var(--space-2);border-radius:var(--radius-control);min-height:44px;min-width:44px;overflow-wrap:anywhere}",
  ".new-menu>ul,.client-shortcuts{display:flex;flex-direction:column;flex-wrap:wrap;gap:var(--space-1);min-width:0}",
  // A shortcut is a compact anchor with a decorative dot in its own track, so
  // a long client name wraps inside the rail instead of widening it.
  ".client-shortcuts a{display:flex;align-items:center;gap:var(--space-2);padding:var(--space-1) var(--space-2);border-radius:var(--radius-control);font-size:var(--size-sm);min-height:33px;min-width:0;overflow-wrap:anywhere;text-decoration:none}",
  ".client-shortcuts a::before{content:'';width:8px;height:8px;border-radius:var(--radius-pill);background-color:var(--dot-odd);flex:0 0 auto}.client-shortcuts a[data-dot-tone=teal]::before{background-color:var(--dot-even)}",
  "nav:not([class]){display:flex;flex-wrap:wrap;gap:var(--space-2) var(--space-3);min-width:0}",
  // A navigation destination reads as the mockup's `.nav a`: quiet navigation
  // text on the navy rail, semibold, a 7 px corner and a 44 px minimum target;
  // the current page takes the indigo accent fill with its on-accent label, and
  // a hover takes the mockup's lighter raised navy fill with white text. Both
  // link states are pinned, so history never repaints them.
  ".primary-nav a:link,.primary-nav a:visited{color:var(--text)}",
  ".primary-nav a,.archived-nav a{display:flex;align-items:center;gap:var(--space-3);padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);font-weight:var(--weight-normal);font-size:var(--size-sm);min-height:44px;text-decoration:none}",
  ".archived-nav ul{list-style:none;margin:var(--space-0);padding:var(--space-0);min-width:0}",
  ".primary-nav a:hover{background:var(--nav-hover);color:var(--on-nav)}",
  ".primary-nav a[aria-current=page]{background:var(--nav-current);font-weight:var(--weight-bold);color:var(--on-nav)}",
  ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited{color:var(--on-nav)}",
  // The separate Archived destination is a primary destination too, so its
  // current page takes exactly the primary current pair, in the link state and
  // once visited, rather than the quieter navigation ink: the anchor stays
  // readable on its accent fill in both themes.
  ".archived-nav a[aria-current=page]{background:var(--nav-current);font-weight:var(--weight-bold);color:var(--on-nav)}",
  ".archived-nav a[aria-current=page]:link,.archived-nav a[aria-current=page]:visited{color:var(--on-nav)}",
  // The location header is the mockup's crumb: a quiet 13 px muted line over
  // one decorative divider, with its current item in the body ink.
  // The top bar's Location landmark takes a full row of its own when the bar
  // wraps, so a deep chain of long names keeps its links inside the bar rather
  // than pushing the page sideways.
  ".location{padding:var(--space-0);min-width:0;flex:1 1 20rem}",
  ".breadcrumb ol{list-style:none;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);margin:var(--space-0);padding:var(--space-0);min-width:0}",
  ".breadcrumb li{display:flex;align-items:center;gap:var(--space-2);min-width:0;max-width:100%;overflow-wrap:anywhere;font-size:var(--size-sm);color:var(--muted)}",
  ".breadcrumb a{overflow-wrap:anywhere;max-width:100%}",
  ".breadcrumb li:first-child{gap:var(--space-1)}",
  // The separator is the renderer's own decorative chevron, sitting in its own
  // list item with no generated content behind it.
  ".breadcrumb li.crumb-sep{display:flex;align-items:center;color:var(--muted)}",
  ".breadcrumb li.crumb-sep .ico{width:14px;height:14px}",
  // The client profile draws its own banner, and that banner already names the
  // client, so its Location row stops at the section the page belongs to. The
  // trimming is presentation only and keyed off the banner's own marker: every
  // other record page keeps drawing its whole chain, and this client's own
  // Location link stays in the document where a navigation reader still finds
  // it, and a keyboard focus reveals its name and focus outline instead of
  // dropping it from the tab order.
  ".layout:has([data-client-header]) .breadcrumb [aria-current=page]{color:var(--text);font-weight:var(--weight-semibold);overflow-wrap:anywhere;min-width:0}",
  "main{padding:var(--space-6) var(--space-0) var(--space-4);max-width:none;min-width:0;overflow-wrap:anywhere}",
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
  // The three explicit action roles a page renderer can opt into: the filled
  // primary Add with its inline plus, the compact secondary Add, and the
  // pencil edit control. Each keeps one glyph beside visible text, so the word
  // is always the control's name.
  ".primary-add{display:inline-flex;align-items:center;gap:var(--space-2);text-decoration:none;width:fit-content}",
  // The secondary Add is the reference's borderless text action: the accent
  // word with its small plus, no boundary and no fill (an anchor paints no
  // background of its own), underlined on hover and on keyboard focus like
  // every other text action.
  ".secondary-add{display:inline-flex;align-items:center;gap:var(--space-1);margin:var(--space-0);padding:var(--space-1) var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:var(--line-height);color:var(--accent);text-decoration:none;border:var(--space-0) solid var(--divider);width:fit-content;min-height:24px}",
  ".secondary-add:link,.secondary-add:visited{color:var(--accent)}",
  ".secondary-add:hover,.secondary-add:focus-visible{text-decoration:underline}",
  ".secondary-add .ico{width:14px;height:14px}",
  // The pencil edit control is the reference's icon-only row action: one muted
  // glyph in a square target, whose whole name is the visually-hidden
  // `Edit <record name>` label beside it.
  ".pencil-edit{display:inline-grid;place-items:center;margin:var(--space-0);padding:var(--space-0);width:30px;height:30px;min-height:24px;min-width:24px;border-radius:var(--radius-control);text-decoration:none}",
  ".pencil-edit:link,.pencil-edit:visited{color:var(--muted)}",
  ".pencil-edit:hover,.pencil-edit:focus-visible{background:var(--surface-muted);color:var(--accent)}",
  ".pencil-edit .ico{width:15px;height:15px}",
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
  // The composed work row's two inner lines — the linked title with its pencil,
  // and the metadata run of owner, priority, status and date — are declared for
  // every surface that renders them, so the client profile and the engagement
  // and project histories print the same row from the same sheet.
  ".row-content>.rowtop{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-2);min-width:0}",
  ".row-content>.rowtop>.target{flex:1 1 auto;min-width:0;font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".row-content>.rowtop>.target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".row-content>.rowtop>.pencil-edit{margin-left:auto;flex:0 0 auto}",
  ".row-content>.facts{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-3);font-size:var(--size-xs);color:var(--muted);min-width:0}",
  ".row-content .facts .owner{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".row-content .facts .priority{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".row-content .facts .priority .ico{width:14px;height:14px}",
  ".row-content .facts .priority.high{color:var(--danger-text)}",
  ".row-content .facts .date{display:inline-flex;align-items:center;gap:var(--space-1);margin-left:auto;min-width:0;overflow-wrap:anywhere}",
  ".row-content .facts .date .ico{width:14px;height:14px}",
  ".row-content>.urgency{margin:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);text-align:right;min-width:0}",
  ".row-content>.urgency.late{color:var(--danger-text)}",
  ".row-content>.urgency.soon{color:var(--warning-text)}",
  // A dated meeting row owns both outer tracks: its own three-track grid is
  // the whole row, so its single content wrapper spans the row and the pencil
  // reaches the trailing edge on the engagement and project histories too.
  ".rows>.row:has(.client-meeting-row)>.row-content,.row:has(.client-meeting-row)>.row-content{grid-column:1/-1}",
  ".row>.row-edit{margin-top:var(--space-0);justify-self:end}",
  ".table-scroll{max-width:100%;overflow-x:auto;overflow-y:visible;padding:var(--space-2);scroll-padding:var(--space-2)}",
  "table{width:100%;border-collapse:collapse;min-width:32rem}",
  "th,td{padding:var(--space-2);border-bottom:1px solid var(--divider);text-align:left;vertical-align:top;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
  // The mockup's table header: the inset surface, a semibold muted label and
  // one line under the row.
  "th{overflow-wrap:normal;text-wrap:nowrap}",
  "th{font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--muted)}",
  "time,small,dd,.field-value{font-variant-numeric:tabular-nums}",
  ".field{display:flex;flex-wrap:wrap;gap:0 var(--space-2);min-width:0}",
  ".field-label{font-weight:var(--weight-semibold);color:var(--muted)}",
  ".field-value{min-width:0;overflow-wrap:anywhere}",
  ".archive-control>summary{padding:var(--space-2) var(--space-3);min-width:24px;min-height:24px;cursor:pointer}",
  ".archive-notice{border:1px solid var(--warning-line);border-left-width:var(--space-1);background:var(--warning-bg);color:var(--warning-text);padding:var(--space-2) var(--space-3);margin:var(--space-3) 0;border-radius:var(--radius-control)}",
  // The mockup's compact status badge: a 5 px corner, a 11-14 px semibold
  // label, one tint pair per tone and no border ring, so the label is the whole
  // meaning and colour never carries it alone. The dot is decorative, painted
  // in the label's own ink, so it adds no colour meaning.
  ".badge{display:inline-block;overflow-wrap:normal;text-wrap:nowrap;border-radius:var(--radius-badge);padding:var(--space-0) var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height-badge);background:var(--info-bg);color:var(--info-text)}",
  ".badge::before{content:'';display:inline-block;width:5px;height:5px;margin-right:var(--space-1);border-radius:var(--radius-pill);background-color:currentColor;vertical-align:middle}",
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
  // At 901 px the navy rail spans the top bar and the content rows in one
  // full-height column, the top bar keeps the Location landmark and the one New
  // record disclosure, the phone Menu and compact brand step aside, and the
  // content keeps 32 px inline padding. The rail paints its own ink, rebinds the
  // focus ring to the periwinkle that clears 3:1 on navy, and keeps Archived at
  // its foot.
  "@media (min-width:901px){.layout{grid-template-areas:'sidebar masthead' 'sidebar content';grid-template-columns:14rem minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);gap:var(--space-0) var(--space-0);padding:var(--space-0);min-height:100vh;min-height:100dvh}.content{padding:var(--space-0) var(--space-8)}.content .client-header{margin-top:var(--space-4)}.masthead{padding:var(--space-3) var(--space-6);background:var(--surface);border-bottom-color:var(--divider);min-height:0}.masthead .brand,.masthead .brand:link,.masthead .brand:visited{color:var(--text)}.masthead .brand:hover{color:var(--accent)}.masthead .brand small{color:var(--muted)}.masthead .brand.mobile-brand{display:none}.masthead .phone-menu{display:none}.masthead .phone-menu>summary{display:none}.masthead .desktop-location{display:block;flex:1 1 20rem;min-width:0}.layout:has([data-client-header]) .desktop-location .breadcrumb ol>li:has(>a):not(:focus-within){position:absolute;width:1px;height:1px;margin:var(--space-0);padding:var(--space-0);overflow:hidden;clip-path:inset(50%);white-space:nowrap}.layout:has([data-client-header]) .desktop-location .breadcrumb ol>li.crumb-sep:has(+li>a:not(:focus-within)){display:none}.masthead .new-menu{margin-left:auto}.masthead .new-menu>summary{border-color:var(--control-border);background:var(--surface);color:var(--text)}.masthead .new-menu>summary:hover,.masthead .new-menu>summary:focus-visible{background:var(--surface-muted);color:var(--text)}.sidebar{grid-area:sidebar;background:var(--nav);color:var(--navtext);border-right:1px solid var(--navline);--focus:var(--focus-rail);display:block}.sidebar .rail-inner{display:flex;flex-direction:column;position:sticky;top:var(--space-0);height:100vh;height:100dvh;max-height:100vh;max-height:100dvh;overflow-y:auto;padding:var(--space-4);min-width:0}.sidebar .brand,.sidebar .brand:link,.sidebar .brand:visited,.sidebar .brand:hover{color:var(--on-nav)}.sidebar .brand small{color:var(--navtext)}.sidebar .nav-title{color:var(--nav-caption);font-weight:var(--weight-semibold);font-size:var(--size-xs);letter-spacing:.13em}.sidebar .primary-nav ul,.sidebar .archived-nav ul{margin-top:var(--space-0)}.sidebar .primary-nav a:link:not([aria-current=page]),.sidebar .primary-nav a:visited:not([aria-current=page]),.sidebar .archived-nav a:link:not([aria-current=page]),.sidebar .archived-nav a:visited:not([aria-current=page]){color:var(--navtext)}.sidebar .primary-nav a:hover:not([aria-current=page]),.sidebar .archived-nav a:hover:not([aria-current=page]){background:var(--nav-hover);color:var(--on-nav)}.sidebar .primary-nav a[aria-current=page],.sidebar .archived-nav a[aria-current=page]{background:var(--nav-current);border-left:3px solid var(--focus-rail);padding-left:var(--space-2);font-weight:var(--weight-bold);color:var(--on-nav)}.sidebar .client-shortcuts{border-top:1px solid var(--navline);margin-top:var(--space-4);padding-top:var(--space-4)}.sidebar .client-shortcuts a,.sidebar .client-shortcuts a:link,.sidebar .client-shortcuts a:visited{color:var(--navtext)}.sidebar .client-shortcuts a:hover{background:var(--nav-hover);color:var(--on-nav)}.sidebar .nav-foot{border-top:1px solid var(--navline);margin-top:auto;padding-top:var(--space-2)}.content{padding:var(--space-0) var(--space-8);min-width:0}main{padding:var(--space-4) var(--space-0)}}",

  // Home's introduction, tiles and agenda. Every rule here is scoped to a
  // Home-owned class, so no other surface inherits the overview's composition:
  // the introduction is the heading with its request-local date beside one
  // primary start, the tiles are a two-column grid whose featured overdue tile
  // spans both tracks on a phone, and the agenda is a panel of divided groups.
  ".home-intro-text{min-width:0;flex:1 1 20rem}",
  ".home-intro h1{margin-bottom:var(--space-1)}",
  ".home-day{margin:var(--space-0);color:var(--muted);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".home-day .ico{margin-right:var(--space-1);color:var(--muted)}",
  ".home-start{margin:var(--space-0);min-width:0;flex:0 1 auto}",
  // The tiles: two shrinkable tracks, the featured overdue tile across both on
  // a phone. Every tile keeps the same white surface; the featured one is the
  // reference's wider navy tile with its contour lines behind the content.
  ".stats{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--space-3);min-width:0;margin-bottom:var(--space-4)}",
  ".stats>*{min-width:0;overflow-wrap:anywhere}",
  ".stat{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);padding:var(--space-4);border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text);text-decoration:none;min-width:0;position:relative;overflow:clip}",
  ".stat:link,.stat:visited,.stat:hover{color:var(--text)}",
  // An actionable tile is a control, so its edge is the shared control border in
  // both themes rather than the softer divider the inert zero tile keeps.
  ".stat:hover,.stat:focus-visible{border-color:var(--accent)}",
  "a.stat{border:1px solid var(--control-border)}",
  ".stat-label{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted);min-width:0;overflow-wrap:anywhere;position:relative;z-index:1}",
  ".stat-label .ico{width:24px;height:24px;padding:var(--space-1);border-radius:var(--radius-control);color:var(--accent);background:var(--info-bg);box-sizing:content-box}",
  ".stat strong{font-size:var(--size-xl);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);font-variant-numeric:tabular-nums;position:relative;z-index:1}",
  ".stat .hint{font-size:var(--size-sm);color:var(--muted);min-width:0;overflow-wrap:anywhere;position:relative;z-index:1}",
  ".stat .hint time{white-space:normal}",
  // Only the weekly range stays unbroken; every other hint wraps naturally, so
  // a long overdue or waiting title still wraps inside the tile.
  ".stat .stat-range{display:inline;min-width:0}",
  // The featured overdue tile is the reference's wide navy one: white content
  // over its contour lines, and a written urgency label rather than a colour.
  // The surface, foreground, icon and contour art hold for every count, so an
  // empty tile is the same navy tile saying `0` in the same readable ink.
  ".stat-overdue{border-color:var(--featured);background:var(--featured);color:var(--on-nav)}",
  ".stat-overdue:link,.stat-overdue:visited,.stat-overdue:hover{color:var(--on-nav)}",
  ".stat-overdue .stat-label,.stat-overdue .stat-label .ico,.stat-overdue .hint,.stat-overdue strong{color:var(--on-nav)}",
  ".stat-overdue .stat-label .ico{background:var(--featured-icon)}",
  ".stat-waiting .stat-label .ico{color:var(--warning-text);background:var(--warning-bg)}",
  ".stat-due .stat-label .ico{color:var(--accent);background:var(--info-bg)}",
  // The decorative contour art sits toward the right of the featured tile,
  // behind the content, at the reference's own density.
  ".contour{position:absolute;top:var(--space-0);right:var(--space-0);width:60%;height:100%;pointer-events:none;fill:none;stroke:var(--featured-line);stroke-width:1}",
  // The companion tiles' own zero state keeps the quiet ink pair; the featured
  // tile is excluded so its count stays readable over the navy surface.
  ".stat:not(.stat-overdue).is-zero{color:var(--text)}",
  ".stat:not(.stat-overdue).is-zero strong{color:var(--muted)}",
  // The agenda: one panel of divided groups, each with its own tinted heading
  // rule, then the rows and the footer starts.
  ".panel{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4);min-width:0;overflow-wrap:anywhere}",
  ".panelhead{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);min-width:0;margin-bottom:var(--space-2)}",
  ".panelhead h2{margin:var(--space-0);display:flex;align-items:center;gap:var(--space-2);min-width:0;overflow-wrap:anywhere}",
  // The board control sits at the far end of the panel header, so the heading and
  // the control never read as one run of text.
  ".panelhead .board-link{margin:var(--space-0) var(--space-0) var(--space-0) auto;min-width:0;font-size:var(--size-xs);font-weight:var(--weight-semibold)}",
  ".panelhead .board-link>a{display:inline-flex;align-items:center;gap:var(--space-1);color:var(--accent);text-decoration:none;min-height:28px;overflow-wrap:anywhere}",
  ".panelhead .board-link .ico{width:14px;height:14px}",
  ".agenda-group{border-top:1px solid var(--divider);min-width:0;scroll-margin-top:var(--space-4)}",
  ".agenda-group:first-of-type{border-top:var(--space-0) solid var(--divider)}",
  // Each group opens with its tinted heading band: the leading dot and the
  // group's display name together at the left, the applicable range opposite.
  ".grouphead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-1) var(--space-3);background:var(--surface-muted);border-block:1px solid var(--divider);padding:var(--space-2) var(--space-0);min-width:0}",
  ".grouphead>h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);letter-spacing:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".grouphead>h2>i{width:7px;height:7px;border-radius:var(--radius-pill);background:var(--accent);flex:0 0 auto}",
  "#overdue>.grouphead>h2>i{background:var(--danger-text)}",
  "#due-soon>.grouphead>h2>i{background:var(--info-text)}",
  "#waiting>.grouphead>h2>i{background:var(--warning-text)}",
  // The Open blockers dot takes the neutral Open state's own foreground, the
  // same ink the group's rows wear on their Open chip, so the heading and its
  // record read as one workflow state in both themes.
  '[data-group-id=blockers]>.grouphead>h2>i[data-tone="neutral"]{background:var(--text)}',
  "#overdue>.grouphead>h2{color:var(--danger-text)}",
  "#due-soon>.grouphead>h2{color:var(--info-text)}",
  "#waiting>.grouphead>h2{color:var(--warning-text)}",
  ".grouphead>.range{font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".group .rows{margin:var(--space-0)}",
  // One task row in three lines: the linked title with its status badge
  // opposite, the slash-separated ancestry line, then the owner and priority at
  // the left with the calendar date at the right. The title and ancestry tracks
  // shrink and wrap, so the status, date and actions are never pushed out.
  ".group li.row{border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0);display:flex;flex-direction:column;align-items:stretch;gap:var(--space-1);min-width:0}",
  ".group li.row:last-child{border-bottom:var(--space-0) solid var(--divider)}",
  ".group .rowtop{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-2);min-width:0}",
  ".group .target{font-weight:var(--weight-semibold);min-width:0;flex:1 1 auto;overflow-wrap:anywhere}",
  ".group .target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".group .ancestry{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-0) var(--space-2);font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".group .ancestry>a{min-width:0;max-width:100%;color:var(--muted);overflow-wrap:anywhere}",
  ".group .ancestry>a:hover,.group .ancestry>a:focus-visible{color:var(--accent)}",
  ".group .facts{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-3);min-width:0;font-size:var(--size-xs);color:var(--muted)}",
  ".group .owner{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".group .priority{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".group .priority .ico{width:14px;height:14px}",
  ".group .priority.high{color:var(--danger-text)}",
  ".group .date{display:inline-flex;align-items:center;gap:var(--space-1);margin-left:auto;min-width:0;overflow-wrap:anywhere}",
  ".group .date .ico{width:14px;height:14px}",
  ".group .date.late{color:var(--danger-text)}",
  ".group .date.today{color:var(--accent)}",
  ".avatar{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:var(--radius-pill);background:var(--info-bg);color:var(--info-text);font-size:var(--size-xs);font-weight:var(--weight-bold);flex:0 0 auto}",
  ".home-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-4);min-width:0}",
  ".home-grid>*{min-width:0}",
  // A linked record name inside the Home grid — an agenda task or work item, an
  // activity target, a finished engagement — is the row's readable title: it
  // takes the body ink at rest and after a visit, never the ordinary link or
  // visited colour. The rule names the title field every Home region marks, so
  // one declaration covers the agenda, both activity lists and the engagements
  // panel; `:not(:hover)` leaves the shared accent hover and the `ui-link`
  // underline and focus ring to supply the interaction cues.
  ".home-grid [data-field=title] a:not(:hover){color:var(--text)}",
  ".home-panel{min-width:0;overflow-wrap:anywhere}",
  ".home-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);margin-top:var(--space-6);min-width:0}",
  ".home-actions>p{margin:var(--space-0)}",
  ".home-actions .add-engagement{flex:0 1 auto;min-width:0;margin:var(--space-0)}",
  ".home-actions .add-engagement>summary{display:inline-flex;align-items:center;gap:var(--space-1);padding:var(--space-1) var(--space-0);min-width:24px;min-height:24px;margin-top:var(--space-0);cursor:pointer;font-weight:var(--weight-semibold);font-size:var(--size-xs);line-height:var(--line-height);border:var(--space-0) solid var(--divider);border-radius:var(--radius-control);background:var(--surface);color:var(--accent);overflow-wrap:anywhere}",
  ".home-actions .add-engagement>summary .ico{width:13px;height:13px}",
  ".home-actions .add-engagement[open]>summary .ico{transform:rotate(180deg)}",
  ".home-actions .add-engagement ul.rows{margin-top:var(--space-2);min-width:0;max-width:80vw;border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--surface);padding:var(--space-1)}",
  ".home-actions .add-engagement ul.rows>li.row{border-bottom:var(--space-0) solid var(--divider);padding:var(--space-1) var(--space-2);display:block}",
  ".home-panel .group{min-width:0}",
  // The secondary column: two separate panels stacked in one column, the
  // activity feed above the engagements. Both are ordinary panels, so they keep
  // the shared surface, divider and radius; only the interior lists are scoped
  // here. Every text track shrinks, and every link and name wraps rather than
  // pushing the column wider than its track.
  ".home-secondary{display:flex;flex-direction:column;gap:var(--space-4);min-width:0}",
  ".home-secondary>.panel{padding:var(--space-0);min-width:0}",
  ".home-secondary .panelhead{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);margin:var(--space-0)}",
  ".home-secondary .panelhead h2{margin:var(--space-0);font-size:var(--size-md);min-width:0;overflow-wrap:anywhere}",
  ".home-secondary .panelhead>.ico{width:19px;height:19px;color:var(--muted)}",
  // The connected activity list: a small decorative kind tile in its own
  // track, one vertical connector between neighbours, and a body track that
  // holds the linked title, the ancestry line and the action-with-age line.
  ".home-secondary .activity-list{margin:var(--space-0);padding:var(--space-3) var(--space-4) var(--space-0);min-width:0}",
  ".home-secondary .activity-list>li.row,.home-secondary .activity-earlier ol>li.row{display:grid;grid-template-columns:30px minmax(0,1fr);gap:var(--space-2) var(--space-3);position:relative;padding:var(--space-0) var(--space-0) var(--space-3);border-bottom:var(--space-0) solid var(--divider);align-items:start;min-width:0}",
  ".home-secondary .activity-list>li.row:not(:last-child)::before,.home-secondary .activity-earlier ol>li.row:not(:last-child)::before{content:'';position:absolute;top:31px;bottom:var(--space-1);left:14px;width:1px;background:var(--divider)}",
  ".event-icon{width:30px;height:30px;display:grid;place-items:center;border-radius:var(--radius-control);color:var(--info-text);background:var(--info-bg);flex:0 0 auto}",
  ".event-icon .ico{width:16px;height:16px}",
  ".event-icon.engagement,.event-icon.item{color:var(--info-text);background:var(--info-bg)}",
  ".event-icon.client,.event-icon.project{color:var(--success-text);background:var(--success-bg)}",
  ".event-icon.meeting{color:var(--warning-text);background:var(--warning-bg)}",
  ".activity-body{display:flex;flex-direction:column;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".activity-body .target{font-weight:var(--weight-semibold);font-size:var(--size-sm);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".activity-body .target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".activity-body .ancestry{font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  // The ancestry anchors sit in the muted track rather than the body ink, so a
  // long client and engagement pair reads as one quiet line under the title
  // instead of competing with it; they keep the ordinary link treatment and take
  // the accent on hover and focus.
  ".activity-body .ancestry a,.activity-body .ancestry a:visited,.eng-body .ancestry a,.eng-body .ancestry a:visited{color:var(--muted);overflow-wrap:anywhere;max-width:100%}",
  ".activity-body .ancestry a:hover,.eng-body .ancestry a:hover,.activity-body .ancestry a:focus-visible,.eng-body .ancestry a:focus-visible{color:var(--accent)}",
  ".activity-body .activity-meta{margin:var(--space-0);font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  // The earlier events sit in normal flow in the panel's own footer, under one
  // divider, as one native disclosure that starts closed and rotates its own
  // glyph when opened.
  ".home-secondary .activity-earlier{border-top:1px solid var(--divider);min-width:0}",
  ".home-secondary .activity-earlier>summary{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);padding:var(--space-3) var(--space-4);min-width:24px;min-height:44px;cursor:pointer;color:var(--accent);font-weight:var(--weight-semibold);font-size:var(--size-xs);overflow-wrap:anywhere}",
  ".home-secondary .activity-earlier>ol{margin:var(--space-0);padding:var(--space-0) var(--space-4) var(--space-0);border-top:1px solid var(--divider)}",
  ".home-secondary .activity-earlier>summary .ico{width:15px;height:15px}",
  ".home-secondary .activity-earlier[open]>summary .ico{transform:rotate(180deg)}",
  // The compact engagement rows: the client's initials tile, the linked
  // engagement title over the linked client name, and the stored status badge
  // at the far end.
  ".home-secondary .engagement-list{display:flex;flex-direction:column;min-width:0}",
  ".home-secondary .mini-eng{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-3);border-top:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-width:0}",
  ".home-secondary .mini-eng:first-child{border-top:var(--space-0) solid var(--divider)}",
  ".home-secondary .mini-eng>.client-tile{display:inline-flex;align-items:center;justify-content:center;width:33px;height:33px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-weight:var(--weight-bold);font-size:var(--size-xs);flex:0 0 auto}",
  ".eng-body{display:flex;flex-direction:column;gap:var(--space-0);flex:1 1 8rem;min-width:0;overflow-wrap:anywhere}",
  ".eng-body .target{margin:var(--space-0);font-weight:var(--weight-semibold);font-size:var(--size-sm);line-height:var(--line-height-tight);min-width:0;overflow-wrap:anywhere}",
  ".eng-body .target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".eng-body .ancestry{font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".home-secondary .mini-eng>.badge{margin-left:auto;flex:0 0 auto}",
  ".home-secondary .eng-body .ancestry{margin:var(--space-0)}",
  ".home-empty{font-weight:var(--weight-semibold)}",
  // The Home agenda panel: one header and one footer that each span the panel
  // edge to edge over their own interior padding, with the body inset held by
  // the group contents and the empty message inside those boundaries. The
  // first band keeps only the header's own bottom rule, so the two never draw
  // a doubled line.
  ".home-work .agenda{padding:var(--space-0)}",
  ".home-work .agenda>.panelhead{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);margin:var(--space-0)}",
  ".home-work .agenda .grouphead{padding:var(--space-2) var(--space-4)}",
  ".home-work .agenda>.agenda-group:first-of-type,.home-work .agenda>.agenda-group:first-of-type>.grouphead{border-top:var(--space-0) solid var(--divider)}",
  ".home-work .agenda .group li.row{padding:var(--space-3) var(--space-4)}",
  ".home-work .agenda>.home-empty{margin:var(--space-0);padding:var(--space-3) var(--space-4)}",
  ".home-work .agenda>.home-actions{margin:var(--space-0);padding:var(--space-3) var(--space-4);border-top:1px solid var(--divider)}",
  ".table-scroll:focus-visible{scroll-margin:var(--space-2)}",
  // The three workspace collections and the Clients directory: one panel that
  // shrinks inside the content column, a heading paired with the page's filled
  // Add action, and a table whose overflow stays inside its own focusable
  // region. Long titles and the header action wrap rather than widening the
  // page, and the panel never forces the table's minimum width on the document.
  ".collection-action{margin:var(--space-0);min-width:0;flex:0 1 auto;display:flex;flex-wrap:wrap;justify-content:flex-end}",
  ".collection-action>.primary-add{margin:var(--space-0)}",
  ".collection-intro,.home-intro{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:var(--space-3) var(--space-4);min-width:0;margin-bottom:var(--space-4)}",
  ".collection-intro-text{min-width:0;flex:1 1 20rem}",
  ".collection-intro h1{margin-bottom:var(--space-0)}",
  ".collection-panel,.collection-table{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-0);min-width:0;max-width:100%;margin:var(--space-0) 0 var(--space-4)}",
  ".collection-panel>.panelhead{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);margin:var(--space-0);min-width:0}",
  ".collection-panel>.panelhead>h2{font-size:var(--size-md);gap:var(--space-2)}",
  ".collection-panel>.panelhead>.head-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  ".collection-panel>.panelhead>.head-icon .ico{width:16px;height:16px}",
  ".collection-panel>.panelhead>.action-primary{margin-left:auto;margin-top:var(--space-0);flex:0 1 auto}",
  ".collection-panel>.rows>li.row{padding:var(--space-3) var(--space-4)}",
  ".collection-panel>p{margin:var(--space-3) var(--space-4);min-width:0;overflow-wrap:anywhere}",
  ".collection-table>.table-scroll{max-width:100%;min-width:0;overflow-x:auto;padding:var(--space-2)}",
  ".collection-table>p{margin:var(--space-3) var(--space-4)}",
  ".tasks-table .phone-label{display:none}",
  // Search and Archived reuse the Clients directory's collection panels: one
  // panel per result or archived family, its header bar carrying the family
  // icon, its name and, on Search, the Showing count and the family's own Add
  // action. The header wraps, so a long count or a per-parent Add wraps under
  // the heading instead of widening the page. Filenames, excerpts and ancestry
  // text take the remaining track and shrink and wrap inside the card.
  ".search-group>.panelhead,.archived-family>.panelhead{align-items:baseline;gap:var(--space-1) var(--space-3)}",
  ".search-group>.panelhead>h2,.archived-family>.panelhead>h2{font-size:var(--size-md);flex:0 1 auto;gap:var(--space-2)}",
  ".search-group>.panelhead>.range{flex:0 1 auto;min-width:0;overflow-wrap:anywhere;margin:var(--space-0);font-size:var(--size-xs);color:var(--muted);font-weight:var(--weight-semibold)}",
  ".search-group>.panelhead>.collection-action{margin-left:auto;margin-top:var(--space-0);flex:0 1 auto;justify-content:flex-end;gap:var(--space-1) var(--space-3);display:flex;flex-wrap:wrap;min-width:0}",
  ".search-group>.rows>li.row{padding:var(--space-3) var(--space-4)}",
  ".search-group>.rows>li.row>.field{flex:1 1 12rem}",
  ".search-group>.rows>li.row>.field>.field-label{flex:0 0 auto}",
  ".search-group>.rows>li.row>.field:first-child{flex:1 1 100%}",
  // The labelled GET search form takes the shared panel surface, so its field,
  // caption and submit control line up with the result cards beneath it.
  // The horizontal separation between the field and the button lives in the
  // column gap alone (24 px, --space-6), so a button that wraps below the field
  // still starts flush left with it. From the 420 px phone breakpoint down the
  // field takes its own full row and the stacked button adds 8 px above itself
  // (--space-2) to the 4 px row gap, leaving 12 px between the two controls so
  // the field's 5 px keyboard focus outline keeps visible clearance.
  ".search-filter{display:flex;flex-wrap:wrap;align-items:flex-end;gap:var(--space-1) var(--space-6);max-width:100%;margin:var(--space-0) 0 var(--space-4);padding:var(--space-3) var(--space-4);min-width:0}",
  ".search-filter>label{margin:var(--space-0);flex:1 1 100%}",
  ".search-filter>input{flex:1 1 14rem;min-width:0;margin:var(--space-0)}",
  ".search-filter>button{flex:0 1 auto;width:fit-content;margin:var(--space-0)}",
  "@media (max-width:420px){.search-filter>input{flex-basis:100%}.search-filter>button{margin-top:var(--space-2)}}",
  "[data-search-prompt],[data-search-empty]{margin:var(--space-3) var(--space-0);min-width:0;overflow-wrap:anywhere}",
  // One compact archived row: the record's own linked title beside its shared
  // Archived badge and, for a meeting, its readable date, then the explanation,
  // the restoration guidance and the ancestry chain on their own lines inside
  // the card, so all three scopes stay readable and wrap rather than widening
  // the panel.
  ".archived-family>.rows>li.row{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);padding:var(--space-3) var(--space-4);min-width:0}",
  ".archived-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3);min-width:0;max-width:100%}",
  ".archived-head>.archived-title{font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".archived-head>.archived-title>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".archived-head>.archived-date{font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".archived-row>.archived-note{font-size:var(--size-sm);color:var(--muted);min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".archived-row>.archived-note>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".archived-empty-panel>.panel-body{padding:var(--space-3) var(--space-4)}",
  "@media (min-width:901px){.home-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.home-grid.home-single{grid-template-columns:minmax(0,1fr)}}",
  // At a phone width the featured tile takes the whole first row and the two
  // quieter tiles share the second; from 561 px each tile keeps one track of
  // the reference's wider-featured three-track row.
  "@media (min-width:561px){.stats{grid-template-columns:minmax(0,1.24fr) minmax(0,1fr) minmax(0,1fr)}}",
  "@media (min-width:901px){.detail-grid{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--space-6)}.detail-grid.detail-single{grid-template-columns:minmax(0,1fr)}}",
  ".hierarchy-detail .engagement-content{min-width:0;overflow-wrap:anywhere}",
  ".hierarchy-detail .engagement-content>:first-child{margin-top:var(--space-0)}",
  ".hierarchy-detail .engagement-content ul.rows{margin-top:var(--space-1)}",
  ".hierarchy-detail .engagement-content .scope-counts{margin-bottom:var(--space-0);font-weight:var(--weight-semibold);color:var(--muted)}",
  ".hierarchy-detail .engagement-content ul+p{margin-bottom:var(--space-0)}",
  // The composed client header: the indigo feature surface of the mockup's
  // client hero, with the decorative initials beside the readable profile
  // label, the page's one h1, its status and visible-engagement count and the
  // trailing Edit action. Every track shrinks, so a long unbroken client name
  // wraps inside the header instead of widening the page, and the header's
  // content wraps at narrow widths in reading order.
  ".client-header{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:var(--space-3) var(--space-4);--focus:var(--focus-rail);background:var(--featured);border:1px solid var(--featured-line);border-radius:var(--radius-panel);color:var(--on-nav);padding:var(--space-4);margin:var(--space-4) 0 0;min-width:0}",
  ".client-header .client-initials{display:flex;align-items:center;justify-content:center;width:2.75rem;height:2.75rem;border-radius:var(--radius-pill);background:var(--featured-icon);color:var(--on-nav);font-weight:var(--weight-bold);font-size:var(--size-sm);letter-spacing:var(--space-0);flex:0 0 auto}",
  ".client-header .client-head-text{min-width:0}",
  ".client-header .client-type{margin:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.13em;color:var(--navtext)}",
  ".client-header h1{margin:var(--space-1) 0 var(--space-2);font-size:var(--size-lg);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);color:var(--on-nav);min-width:0;overflow-wrap:anywhere}",
  ".client-header .client-meta{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-3);margin:var(--space-0);font-size:var(--size-sm);color:var(--navtext);min-width:0;overflow-wrap:anywhere}",
  ".client-header>.action-secondary{margin:var(--space-0);justify-self:end;overflow-wrap:anywhere}",
  ".client-header .badge{flex:0 0 auto}",
  // The jump bar under the header: one wrapping row of in-page destinations
  // and the client board route, each at a full-size target.
  ".client-jump{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-4);margin:var(--space-2) 0 var(--space-4);padding:var(--space-0) var(--space-1) var(--space-3);border:var(--space-0) solid var(--divider);border-bottom:1px solid var(--divider);border-radius:var(--space-0);min-width:0}",
  ".client-jump a{display:inline-flex;align-items:center;gap:var(--space-2);padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);font-weight:var(--weight-semibold);font-size:var(--size-sm);min-height:44px;min-width:24px;overflow-wrap:anywhere;text-decoration:none}",
  ".client-jump a:link,.client-jump a:visited{color:var(--text)}",
  ".client-jump a:hover,.client-jump a:focus-visible{background:var(--surface-muted);color:var(--accent);text-decoration:underline}",
  ".client-jump a:last-child{margin-left:auto}",
  // The panel pairs stack in reading order on narrow screens and take two
  // shrinkable tracks side by side from the shell's desktop breakpoint, so a
  // long name, a long row or a wide tally never widens the document.
  ".client-pair{min-width:0}",
  ".client-pair>.section{padding-top:var(--space-0);margin-top:var(--space-0)}",
  ".client-pair .section:first-child{padding-top:var(--space-0);margin-top:var(--space-0)}",
  // Both cards of the upper pair share their header bar's own height: the one
  // card with an extra action in its head does not lift its divider above its
  // neighbour's.
  ".client-pair>.section>.panelhead{align-items:center;min-block-size:4rem}",
  ".client-pair .section>h2{overflow-wrap:anywhere}",
  // The page's footer: a divided, quiet Record management section whose archive
  // icon and label ride the disclosure itself, with the confirmation form below
  // it. It is a footer rule, never a card of its own.
  ".client-management{min-width:0;margin-top:var(--space-6);padding:var(--space-4) var(--space-0);border-top:1px solid var(--divider);border-bottom:var(--space-0) solid var(--divider);color:var(--muted)}",
  ".client-management>h2{font-size:var(--size-sm);margin:var(--space-0) 0 var(--space-2)}",
  ".client-management .archive-control{min-width:0}",
  ".client-management .archive-control>summary{display:inline-flex;align-items:center;gap:var(--space-2);width:fit-content;color:var(--muted);text-decoration:none;border-radius:var(--radius-control)}",
  ".client-management .archive-control>summary .ico{width:15px;height:15px}",
  ".client-management .archive-control p,.client-management .archive-control form{margin:var(--space-2) 0 var(--space-0);font-size:var(--size-sm)}",
  ".client-management .archive-notice{margin:var(--space-0) 0 var(--space-2)}",
  // A jump destination sits below the masthead rather than under it, so the
  // landed section's heading is not hidden by the sticky top bar.
  "#profile,#work,#meetings{scroll-margin-top:var(--space-4)}",

  // The workspace Add choosers and the shared record form: one panel with a
  // header bar for the chooser, one full-row selection control per engagement,
  // and a form surface whose groups are banded sections and whose inputs keep
  // the mockup's surface fill, control border and 8 px corners. Every rule here
  // is scoped to the chooser's own classes or to `form[data-form]`, so no other
  // surface inherits the composition.
  ".chooser-panel{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-0);margin:var(--space-0) 0 var(--space-4);min-width:0;max-width:100%}",
  ".chooser-panel>.panelhead{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);margin:var(--space-0);min-width:0}",
  ".chooser-panel>.panelhead>h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-md);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);min-width:0}",
  ".chooser-panel>.panelhead .ico{width:19px;height:19px;color:var(--muted)}",
  ".chooser-choices{list-style:none;margin:var(--space-0);padding:var(--space-0);min-width:0}",
  // One whole-row selection control: the client and engagement names on the
  // left, a decorative chevron at the far end, and the full 44 px row as the
  // one tab stop. The row wraps a long pair rather than widening the panel.
  ".chooser-choices>li.row{display:block;border-bottom:1px solid var(--divider);border-top:var(--space-0) solid var(--divider);padding:var(--space-0);margin:var(--space-0);min-width:0}",
  ".chooser-choices>li.row:last-child{border-bottom:var(--space-0) solid var(--divider)}",
  ".chooser-choices>li.row>a{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);padding:var(--space-3) var(--space-4);min-height:44px;border:var(--space-0) solid var(--divider);border-radius:var(--space-0);background:var(--surface);color:var(--text);font-size:var(--size-base);font-weight:var(--weight-semibold);text-decoration:none;min-width:0;width:100%;overflow-wrap:anywhere}",
  ".chooser-choices>li.row>a:link,.chooser-choices>li.row>a:visited{color:var(--text)}",
  ".chooser-choices>li.row>a:hover,.chooser-choices>li.row>a:focus-visible{background:var(--surface-muted);color:var(--accent)}",
  ".chooser-choices>li.row>a::after{content:'';flex:0 0 auto;width:8px;height:8px;margin-left:auto;border-top:2px solid var(--muted);border-right:2px solid var(--muted);transform:rotate(45deg)}",
  ".chooser-prerequisite{margin:var(--space-0) 0 var(--space-2);padding:var(--space-3) var(--space-4);background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);min-width:0;overflow-wrap:anywhere}",
  ".chooser-prerequisite+.chooser-prerequisite{margin-top:var(--space-2)}",
  ".chooser-prerequisite:has(>a){margin:var(--space-2) 0 var(--space-4);padding:var(--space-2) var(--space-4)}",
  // The one form surface: a panel that holds the alert, the groups and the
  // principal action, so a create, edit or corrected form reads as one card.
  "form[data-form]{max-width:32rem;min-width:0;background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4)}",
  "form[data-form]>[role=alert]{background:var(--danger-bg);border:1px solid var(--danger-line);border-left-width:var(--space-1);border-radius:var(--radius-control);color:var(--danger-text);padding:var(--space-2) var(--space-3);margin:var(--space-0) 0 var(--space-4);min-width:0;overflow-wrap:anywhere}",
  "form[data-form]>[role=alert] p,form[data-form]>[role=alert] li{max-width:none;margin:var(--space-1) var(--space-0);overflow-wrap:anywhere}",
  "form[data-form]>[role=alert] ul{margin:var(--space-0);padding-left:var(--space-6)}",
  // A group is the mockup's banded section: the legend sits on the inset surface
  // with one line above and below it, and the controls follow inside the panel.
  "form[data-form]>fieldset{margin:var(--space-0) 0 var(--space-6);padding:var(--space-0);border:var(--space-0) solid var(--divider);min-inline-size:0;max-inline-size:100%}",
  "form[data-form]>fieldset>legend{font-size:var(--size-md);font-weight:var(--weight-semibold);color:var(--text);border-bottom:1px solid var(--divider);padding:var(--space-0) var(--space-0) var(--space-2);margin:var(--space-0) 0 var(--space-2);max-inline-size:100%;overflow-wrap:anywhere}",
  "form[data-form]>fieldset>legend+*{margin-top:var(--space-0)}",
  "form[data-form] .group-guidance{margin:var(--space-2) var(--space-0) var(--space-1);font-size:var(--size-sm);color:var(--muted);max-width:none;overflow-wrap:anywhere}",
  "form[data-form] label{display:block;margin-top:var(--space-3);font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted);overflow-wrap:anywhere}",
  "form[data-form] input,form[data-form] textarea,form[data-form] select{width:100%;max-width:100%;padding:var(--space-2) var(--space-3);font-family:var(--font-sans);font-size:var(--size-base);line-height:var(--line-height);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text)}",
  "form[data-form] textarea{min-height:5rem}",
  "form[data-form] input[aria-invalid=true],form[data-form] textarea[aria-invalid=true],form[data-form] select[aria-invalid=true]{border-color:var(--danger-line)}",
  "form[data-form] [data-field-errors] p{margin:var(--space-1) var(--space-0) var(--space-0);font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--danger-text);max-width:none;overflow-wrap:anywhere}",
  "form[data-form] button[type=submit]{margin-top:var(--space-4);padding:var(--space-2) var(--space-4);font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height);border-radius:var(--radius-control);max-width:100%;overflow-wrap:anywhere;cursor:pointer;min-height:44px;min-width:44px}",
  "form[data-form] button[type=submit]:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)){border:1px solid var(--control-border);background:var(--surface);color:var(--text)}",
  "form[data-form] button[type=submit]:where(:not(.action-primary)):where(:not(.action-secondary)):where(:not(.action-danger)):hover{background:var(--surface-muted)}",
  ".chooser-panel>.panelhead>h2{overflow-wrap:anywhere}",
  // The client record form's own card: one left-aligned 744 px panel with an
  // icon-headed Client details legend, two equal shrinkable columns, a currency
  // inset rate beside a disabled unnamed Status select, a full-width rate help
  // and a right-aligned divided footer. Every colour is a theme token.
  "form[data-form]:has([data-client-group]){max-width:744px;padding:var(--space-0)}",
  "form[data-form]>fieldset[data-client-group]{margin:var(--space-0);padding:var(--space-0);border:var(--space-0) solid var(--divider)}",
  "form[data-form]>fieldset[data-client-group]>legend{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:var(--space-2) var(--space-4);width:100%;margin:var(--space-0);padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);font-size:var(--size-md);font-weight:var(--weight-semibold);color:var(--text);min-height:53px}",
  "[data-client-legend] .head-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  "[data-client-legend] .head-icon .ico{width:16px;height:16px}",
  "[data-client-legend] span:last-child{min-width:0;overflow-wrap:anywhere}",
  "[data-client-fields]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-4);padding:var(--space-4);min-width:0}",
  "[data-client-fields]>.wide{grid-column:1/-1}",
  "[data-client-fields]>div{min-width:0}",
  "[data-client-fields] textarea{min-height:5rem}",
  "[data-client-fields] .rate-field{display:flex;align-items:center;position:relative;min-width:0}",
  "[data-client-fields] .rate-field>span{position:absolute;left:14px;pointer-events:none;color:var(--muted);font-size:var(--size-base)}",
  "[data-client-fields] .rate-field input[type=text]{padding-left:var(--space-8);font-variant-numeric:tabular-nums}",
  "[data-client-fields] label .te-optional{color:var(--muted);font-weight:var(--weight-normal)}",
  "[data-client-fields] select[disabled]{background:var(--soft);border-color:var(--divider);color:var(--muted)}",
  "form[data-form] [data-client-rate-help]{margin:var(--space-0);max-width:65ch;font-size:var(--size-sm);font-weight:var(--weight-normal);color:var(--muted);line-height:1.45}",
  "form[data-form] .form-buttons{display:flex;align-items:center;justify-content:flex-end;gap:var(--space-2);padding:var(--space-4);border-top:1px solid var(--divider);min-width:0;flex-wrap:wrap}",
  "form[data-form] .form-buttons>*{margin-top:var(--space-0)}",
  "@media (max-width:620px){[data-client-fields]{grid-template-columns:minmax(0,1fr);padding:var(--space-3)}[data-client-fields] .rate-help{grid-row:3}form[data-form]>fieldset[data-client-group]>legend{padding:var(--space-2) var(--space-4);min-height:48px}form[data-form] .form-buttons{padding:var(--space-3)}}",
  // The Add engagement form's own card: the same 744 px surface and icon-headed
  // legend as the client card, with the linked parent client above the grouped
  // controls, full-width Name, Objectives and Status, the empty optional dollar
  // rate beside Rounding rule and the tinted rate explanation beneath them.
  "form[data-form]:has([data-engagement-group]){max-width:744px;padding:var(--space-0)}",
  "form[data-form]>fieldset[data-engagement-group]{margin:var(--space-0);padding:var(--space-0);border:var(--space-0) solid var(--divider)}",
  "form[data-form]>fieldset[data-engagement-group]>legend{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:var(--space-2) var(--space-4);width:100%;margin:var(--space-0);padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);font-size:var(--size-md);font-weight:var(--weight-semibold);color:var(--text);min-height:53px}",
  "[data-engagement-legend] .head-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  "[data-engagement-legend] .head-icon .ico{width:16px;height:16px}",
  "[data-engagement-legend] span:last-child{min-width:0;overflow-wrap:anywhere}",
  "[data-engagement-body]{padding:var(--space-4);min-width:0}",
  "[data-client-context]{display:flex;align-items:center;gap:var(--space-3);margin:var(--space-0) 0 var(--space-4);font-size:var(--size-sm);color:var(--muted);min-width:0;flex-wrap:wrap}",
  "[data-client-context]>a{font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  "[data-engagement-fields]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-4);min-width:0}",
  "[data-engagement-fields]>.wide{grid-column:1/-1}",
  "[data-engagement-fields]>div{min-width:0}",
  "[data-engagement-fields] textarea{min-height:5rem}",
  "[data-engagement-fields] .rate-field,[data-engagement-terms] .rate-field,[data-edit-dialog] .rate-field{display:flex;align-items:center;position:relative;min-width:0}",
  "[data-engagement-fields] .rate-field>span,[data-engagement-terms] .rate-field>span,[data-edit-dialog] .rate-field>span{position:absolute;left:14px;pointer-events:none;color:var(--muted);font-size:var(--size-base)}",
  "[data-engagement-fields] .rate-field input[type=text],[data-engagement-terms] .rate-field input[type=text],[data-edit-dialog] .rate-field input[type=text]{padding-left:var(--space-8);font-variant-numeric:tabular-nums}",
  "[data-engagement-fields] label .te-optional,[data-engagement-terms] label .te-optional,[data-edit-dialog] label .te-optional{color:var(--muted);font-weight:var(--weight-normal)}",
  "form[data-form] [data-engagement-rate-help] .ico{width:16px;height:16px;flex:0 0 auto;margin-top:var(--space-1)}",
  "form[data-form] [data-engagement-rate-help]{display:flex;align-items:flex-start;gap:var(--space-2);margin:var(--space-3) var(--space-0) var(--space-0);padding:var(--space-3);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);font-size:var(--size-sm);line-height:1.45;min-width:0;overflow-wrap:anywhere}",
  "form[data-form] [data-engagement-rate-help] p{margin:var(--space-0);min-width:0}",
  "form[data-form] [data-engagement-rate-help] a{color:var(--info-text)}",
  "[data-engagement-body] [data-engagement-rate-note]{margin:var(--space-3) var(--space-0) var(--space-0)}",
  // The Edit engagement popover's own inset and label layout: the shared rate
  // explanation follows the field grid with no extra top margin inside the
  // already-gapped popover body, and its wrapper column stacks each label above
  // its control like every other popover field.
  "[data-edit-dialog] .tw-field>div{display:flex;flex-direction:column;gap:var(--space-1);min-width:0}",
  "[data-edit-dialog] .tw-field label{font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted)}",
  "[data-edit-dialog] [data-engagement-rate-help]{margin-top:var(--space-0)}",
  "[data-engagement-form] .using-client,[data-engagement-terms] .using-client,[data-edit-dialog] .using-client{display:none}",
  "[data-engagement-form]:has([name=hourlyRate]:placeholder-shown) .using-own,[data-engagement-terms]:has([name=hourlyRate]:placeholder-shown) .using-own,[data-edit-dialog] form[data-form]:has([name=hourlyRate]:placeholder-shown) .using-own{display:none}",
  "[data-engagement-form]:has([name=hourlyRate]:placeholder-shown) .using-client,[data-engagement-terms]:has([name=hourlyRate]:placeholder-shown) .using-client,[data-edit-dialog] form[data-form]:has([name=hourlyRate]:placeholder-shown) .using-client{display:inline}",
  "[data-engagement-form]:has([name=hourlyRate]:not(:placeholder-shown)) .using-client,[data-engagement-terms]:has([name=hourlyRate]:not(:placeholder-shown)) .using-client,[data-edit-dialog] form[data-form]:has([name=hourlyRate]:not(:placeholder-shown)) .using-client{display:none}",
  "@media (max-width:620px){[data-engagement-fields]{grid-template-columns:minmax(0,1fr);gap:var(--space-3)}[data-engagement-body]{padding:var(--space-3)}form[data-form]>fieldset[data-engagement-group]>legend{padding:var(--space-2) var(--space-4);min-height:48px}}",


  // The client page's own composition: a patterned hero with its initials, then
  // one flow container with four children in document order — Profile, the
  // Engagements list, the Work stack and the Meetings stack. At a phone width
  // the container is one column, so the reading order is exactly its source
  // order; at a desktop width its two columns continue independently (see the
  // desktop rule below). Every track shrinks so a long name, a long metadata run
  // or a wide tally wraps inside its own card instead of widening the page.
  ".client-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-4);min-width:0;margin-bottom:var(--space-4)}",
  ".client-stack{display:flex;flex-direction:column;gap:var(--space-4);min-width:0}",
  ".client-grid>.section,.client-stack>.section{min-width:0;overflow-wrap:anywhere;padding:var(--space-0)}",
  ".client-grid .panelhead{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--divider);margin:var(--space-0);min-width:0}",
  ".client-grid .panelhead h2{font-size:var(--size-md);gap:var(--space-2)}",
  ".client-grid .panelhead .head-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  ".client-grid .panelhead .head-icon .ico{width:16px;height:16px}",
  ".client-grid .panelhead>.action-primary,.client-grid .panelhead>.secondary-add{margin-left:auto;margin-top:var(--space-0);flex:0 1 auto}",
  ".client-grid .section>h2+:not(.panelhead),.client-grid .section>.panelhead+*{padding:var(--space-0) var(--space-4)}",
  ".client-grid .section>.panelhead+p,.client-grid .section>.panelhead+ul,.client-grid .section>.panelhead+div,.client-grid .section>p,.client-grid .section>ul{margin-top:var(--space-0)}",
  ".client-grid .section>p:last-child,.client-grid .section>ul:last-child,.client-grid .section>div:last-child{padding-bottom:var(--space-4)}",
  ".client-grid .section>p{margin:var(--space-3) var(--space-2)}",
  // The profile facts: adjoining label and value cells in a two-column grid
  // with no column gap, so the cell borders form one continuous row divider
  // from the label edge to the value edge. Ordinary sentence-case muted labels
  // with their own internal spacing, and a value track that shrinks and wraps.
  ".client-grid .profile{margin:var(--space-0);padding:var(--space-0) var(--space-4) var(--space-2)}",
  ".client-grid .profile>dl{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);column-gap:var(--space-0);margin:var(--space-0)}",
  ".client-grid .profile dt{border-top:1px solid var(--divider);padding:var(--space-3) var(--space-3) var(--space-2) var(--space-0)}",
  ".client-grid .profile dt:first-of-type,.client-grid .profile dd:first-of-type{border-top:var(--space-0) solid var(--divider)}",
  ".client-grid .profile dt{font-size:var(--size-sm);font-weight:var(--weight-normal);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .profile dd{margin:var(--space-0);border-top:1px solid var(--divider);padding:var(--space-3) var(--space-0) var(--space-2) var(--space-2);min-width:0;overflow-wrap:anywhere}",
  // The Profile card's leading Hourly rate row: the same proportional label and
  // value tracks as the facts beneath it, the amount emphasised in tabular
  // numerals beside a pencil Edit rate action that becomes Cancel while the
  // native disclosure is open, a muted scope sentence, and an inline editor
  // with an inset dollar prefix, an adjacent Save rate control, its muted help
  // and a full-width open state on narrow screens. Every colour is a token.
  ".client-grid .profile-rate{display:grid;grid-template-columns:minmax(106px,30%) minmax(0,1fr);column-gap:var(--space-2);align-items:center;padding:var(--space-3) var(--space-0) var(--space-2);border-bottom:1px solid var(--divider);min-width:0}",
  ".client-grid .profile-rate>.rate-name{font-size:var(--size-sm);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .profile-rate .rate-change{min-width:0}",
  ".client-grid .profile-rate .rate-change>summary{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);min-height:32px;min-width:0;border-radius:var(--radius-control);cursor:pointer}",
  ".client-grid .profile-rate .rate-value{font-size:var(--size-lg);font-weight:var(--weight-bold);font-variant-numeric:tabular-nums;letter-spacing:-.02em;min-width:0;overflow-wrap:anywhere}",
  ".client-grid .profile-rate .edit-rate{display:inline-flex;align-items:center;gap:var(--space-1);font-size:var(--size-sm);font-weight:var(--weight-bold);color:var(--link);min-height:28px;flex:0 0 auto}",
  ".client-grid .profile-rate .edit-rate .ico{width:16px;height:16px}",
  ".client-grid .profile-rate .edit-cancel,.client-grid .profile-rate .rate-change[open] .edit-rate{display:none}",
  ".client-grid .profile-rate .rate-change[open] .edit-cancel{display:block;color:var(--link);font-weight:var(--weight-bold);font-size:var(--size-sm);flex:0 0 auto}",
  ".client-grid .profile-rate .rate-change>summary:hover .edit-rate,.client-grid .profile-rate .rate-change>summary:hover .edit-cancel{text-decoration:underline;text-underline-offset:3px}",
  ".client-grid .profile-rate>p{grid-column:2;margin:var(--space-0);font-size:var(--size-xs);color:var(--muted);line-height:1.45;min-width:0;overflow-wrap:anywhere}",
  ".client-grid .profile-rate .inline-rate{margin:var(--space-2) var(--space-0) var(--space-0);display:grid;gap:var(--space-2);min-width:0}",
  ".client-grid .profile-rate .rate-label{display:block;font-size:var(--size-sm);color:var(--text);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .profile-rate .rate-label span{color:var(--muted);font-weight:var(--weight-normal)}",
  ".client-grid .profile-rate .rate-input-line{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-2);align-items:center;font-size:var(--size-sm);min-width:0}",
  ".client-grid .profile-rate .rate-input-line .action-primary{padding-inline:var(--space-3)}",
  ".client-grid .profile-rate .rate-field{display:flex;align-items:center;position:relative;min-width:0}",
  ".client-grid .profile-rate .rate-field>span{position:absolute;left:14px;pointer-events:none;color:var(--muted);font-size:var(--size-base)}",
  ".client-grid .profile-rate .rate-field input[type=text]{width:100%;min-width:0;padding:var(--space-2) var(--space-3) var(--space-2) var(--space-8);font-size:var(--size-base);font-variant-numeric:tabular-nums}",
  ".client-grid .profile-rate .inline-rate .rate-help{margin:var(--space-0);max-width:65ch;font-size:var(--size-xs);color:var(--muted);line-height:1.45;min-width:0}",
  ".client-grid .profile-rate:has(details[open]){align-items:start}",
  ".client-grid .profile-rate:has(details[open])>.rate-name{margin-top:var(--space-1)}",
  ".client-grid .profile-rate:has(details[open])>p{grid-row:2;margin-top:var(--space-1)}",
  "@media (min-width:1100px){.client-grid .profile-rate{grid-template-columns:minmax(0,.6fr) minmax(0,1.4fr)}}",
  "@media (max-width:1099px){.client-grid .profile-rate:has(details[open]) .rate-change{grid-column:1/-1}.client-grid .profile-rate:has(details[open])>p{grid-row:auto;grid-column:1/-1}}",
  "@media (max-width:600px){.client-grid .profile-rate{grid-template-columns:106px minmax(0,1fr);padding-top:var(--space-2)}.client-grid .profile-rate>p{grid-column:1/-1}.client-grid .profile-rate .rate-change>summary{min-height:40px}}",
  // One engagement row: its linked name and status, then each project card.
  ".client-grid ul.engagements,.client-grid ul.projects,.client-grid ul.counts,.client-grid ul.rows{margin:var(--space-0);padding:var(--space-0);list-style:none}",
  ".client-grid .engagement-content{padding:var(--space-3) var(--space-2);min-width:0}",
  // The profile's one engagement list reclaims the redundant wrapper inset: the
  // panel's shared 16 px content edge plus the row's own 4 px reaches the
  // reference's roughly 21 px inset to the engagement heading, its project card
  // and its Add project, and the closing 4 px under Add project plus the list's
  // own 16 px leaves about 20 px beneath it while neighbouring engagements keep
  // their separation. The project card's internal padding stays its own step.
  ".client-pair .engagement-content{padding:var(--space-3) var(--space-1) var(--space-1)}",
  ".client-grid .section>.panelhead+ul.engagements{border-top:var(--space-0) solid var(--divider)}",
  ".client-grid .eng-title{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);min-width:0}",
  ".client-grid .eng-title>a,.client-grid .eng-title h3>a,.client-grid .eng-title h4>a{flex:1 1 auto;min-width:var(--space-0);max-width:100%;overflow-wrap:anywhere}",
  ".client-grid .eng-title>.badge{flex:0 0 auto;margin-left:auto}",
  // The engagement name is a parent heading above its project heading: both take
  // the bold weight, both may wrap a long stored name, and neither widens the
  // row it heads.
  ".client-grid .eng-title h3,.client-grid .eng-title h4{margin:var(--space-0);font-size:var(--size-base);font-weight:var(--weight-bold);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .eng-title h3{flex:1 1 auto}",
  ".client-grid .eng-title h4{display:flex;align-items:center;gap:var(--space-1);font-size:var(--size-sm)}",
  // One nested project card: the `Project` label, the folder-and-name heading
  // opposite the stored status, then the project's own tally as four columns of
  // a number over its written status. The card encloses its content on its own
  // soft surface inside the engagement's row.
  ".client-grid .project{display:block;background:var(--soft);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-3);margin:var(--space-3) 0 var(--space-2);min-width:0}",
  ".client-grid .project .eng-title{justify-content:space-between;align-items:flex-start;gap:var(--space-2)}",
  ".client-grid .project .eng-title>h4{flex:1 1 auto}",
  ".client-grid .project .eng-title>.badge{flex:0 0 auto;margin-left:auto}",
  ".client-grid .eyebrow{font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}",
  ".client-grid .caption{margin:var(--space-2) var(--space-0) var(--space-1);font-size:var(--size-xs);color:var(--muted);min-width:0}",
  // The four labelled task counts: a count over its written status, each in its
  // own status colour, wrapping in the card rather than overflowing it.
  // The project's own four labelled counts: one grid of a count over its written
  // status. Only the project tally takes the four columns; the engagement's own
  // tally stays an ordinary list so it can never inherit the project's tracks.
  ".client-grid ul.counts[data-count-scope=project]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-1) var(--space-2)}",
  ".client-grid ul.counts[data-count-scope=project] li{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);min-width:0;max-width:100%}",
  ".client-grid ul.counts li>strong{font-size:var(--size-md);font-weight:var(--weight-bold);line-height:var(--line-height-tight);font-variant-numeric:tabular-nums}",
  // Each project label is one unbroken written status: it never splits mid-word,
  // and its own column is as wide as the label and its dot together.
  ".client-grid ul.counts .badge{padding:var(--space-0);background-color:transparent;white-space:normal;text-wrap:nowrap;overflow-wrap:normal;word-break:keep-all;hyphens:none;max-width:100%;min-width:var(--space-0);font-size:var(--size-xs);line-height:var(--line-height-badge)}",
  ".client-grid ul.counts[data-count-scope=project] .badge{display:block}",
  ".client-grid ul.counts[data-count-scope=project] .badge::before{margin-right:var(--space-1);width:4px;height:4px}",
  // The client profile's own engagement tally stays a plain wrapping list in
  // document flow, each figure beside its written label.
  ".client-grid ul.counts[data-count-scope=engagement]{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3)}",
  ".client-grid ul.counts[data-count-scope=engagement] li{display:inline-flex;align-items:baseline;gap:var(--space-1);min-width:0;max-width:100%}",
  ".client-grid ul.counts[data-count-scope=engagement] .badge{display:inline-block}",
  ".client-grid .engagements+.caption,.client-grid .caption+.counts{margin-top:var(--space-1)}",
  // Both of the client profile's tally scopes — the project's inside its card and
  // the engagement's beneath its projects — take one four-track grid of a figure
  // above its complete written caption and dot, in the reference's proportions.
  // Each track is as wide as its own caption needs, so `In progress` keeps its
  // whole word and the leftover width becomes visible separation before the
  // next dot rather than clipped or wrapped text.
  ".client-pair ul.counts[data-count-scope]{display:grid;grid-template-columns:repeat(4,auto);justify-content:space-between;align-items:start;gap:var(--space-1) var(--space-2)}",
  ".client-pair ul.counts[data-count-scope] li{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);min-width:var(--space-0)}",
  ".client-pair ul.counts .badge{text-wrap:nowrap}",
  // Work's tallies: both scopes share one four-column treatment, overriding
  // the client-grid rules above rather than changing the profile. Each list
  // takes the one common Work inset and nothing more, so the two tallies of a
  // card accumulate the same content edge from both card edges at every
  // breakpoint instead of one list sitting a step further in than the other.
  // The engagement's own composition: one common content gutter stated once on
  // the leaves that hold content and never on the wrappers between them, so
  // every heading, tally, sentence and row of Work and Meetings begins and ends
  // at the same edge of its card at every breakpoint.
  ".engagement-detail ul.counts[data-count-scope]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-1) var(--space-2);padding-inline:var(--space-4)}",
  ".engagement-detail ul.counts[data-count-scope] li{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);min-width:var(--space-0);max-width:100%}",
  ".engagement-detail ul.counts[data-count-scope] .badge{text-wrap:wrap;overflow-wrap:break-word;word-break:normal}",
  // Both Work tally scopes draw the same 4 px status dot with the same 4 px
  // separation, so `In progress` spends equal caption space in the engagement
  // and the project rows and the two lists hold their columns in line.
  ".engagement-detail ul.counts[data-count-scope] .badge::before{margin-right:var(--space-1);width:4px;height:4px}",
  ".engagement-detail>.section>section{margin:var(--space-0);padding:var(--space-2) var(--space-0);border-top:1px solid var(--divider)}",
  ".client-grid.engagement-detail>.section>:is(section,[data-tally-block]),.client-grid.engagement-detail .group-head{padding-inline:var(--space-0)}",
  ".client-grid.engagement-detail :is(section>:is(h2,h3,h4,p),[data-tally-block]>:is(h3,p),ul.counts[data-count-scope],li.row){padding-inline:var(--space-4)}",
  // One header group carries its own controls in a wrapping row; the panel head
  // and the project head share the same vertical padding and minimum height so
  // the Work and Meetings bands line up.
  ".engagement-detail :is(.group-head,.header-actions){display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);min-width:0}",
  ".engagement-detail .group-head>h3{min-width:0;overflow-wrap:anywhere;margin:var(--space-0)}",
  ".engagement-detail .panelhead .header-actions{margin-left:auto}",
  // Work and Meetings share one head: matching vertical padding, minimum
  // height and centred alignment, with the one segmented control group at the
  // trailing edge and the inherited primary button margin reset inside it.
  ".engagement-detail>.section:is([data-record-panel=Work],[data-record-panel=Meetings])>[data-panel-head]{padding-block:var(--space-2);min-block-size:64px;align-items:center;gap:var(--space-2) var(--space-3)}",
  ".engagement-detail>.section:is([data-record-panel=Work],[data-record-panel=Meetings])>[data-panel-head]>h2{min-width:0;overflow-wrap:anywhere;margin:var(--space-0);line-height:var(--line-height-tight)}",
  ".engagement-detail .panelhead .header-actions>.action-primary{margin-top:var(--space-0);margin-bottom:var(--space-0);min-height:44px;min-width:44px;display:inline-flex;align-items:center;justify-content:center;gap:var(--space-1);padding:var(--space-1) var(--space-3);font-size:var(--size-xs);line-height:var(--line-height)}",
  // The segmented control group: one joined bar of compact actions, each
  // centred on its own line box, the filled primary first and the secondary
  // destinations after it with one divider between them.
  ".engagement-detail .header-actions.tools{gap:var(--space-0);border:1px solid var(--divider);border-radius:var(--radius-control);padding:var(--space-0);margin-left:auto;min-width:0;max-width:100%}",
  ".engagement-detail .header-actions.tools>:is(.ui-link,.action-primary,.action-secondary){margin:var(--space-0);border-radius:var(--space-0);min-height:44px;display:inline-flex;align-items:center;justify-content:center;gap:var(--space-1);padding:var(--space-1) var(--space-3);font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:var(--line-height);max-width:100%}",
  ".engagement-detail .header-actions.tools>:first-child{border-top-left-radius:var(--radius-control);border-bottom-left-radius:var(--radius-control)}",
  ".engagement-detail .header-actions.tools>:last-child{border-top-right-radius:var(--radius-control);border-bottom-right-radius:var(--radius-control)}",
  ".engagement-detail .header-actions.tools>.ui-link+.ui-link,.engagement-detail .header-actions.tools>:is(.action-primary,.action-secondary)+:is(.ui-link,.action-primary,.action-secondary){border-left:1px solid var(--divider)}",
  ".engagement-detail .header-actions.tools .ui-link:not(.action-primary){color:var(--accent)}",
  // The decorative glyphs keep the accent or muted ink of their own link and
  // are marked where they are drawn, so a reader names the cue beside its word.
  ".engagement-detail .header-actions .ico{width:16px;height:16px;flex:none}",
  ".engagement-detail .open-project{color:var(--info-text);background:var(--info-bg);gap:var(--space-1)}",
  ".engagement-detail .open-project:link,.engagement-detail .open-project:visited{color:var(--info-text)}",
  // A project group opens with a named head: the small Project label above the
  // escaped name, and its three controls beside it.
  ".engagement-detail [data-project-scope]{border-top:1px solid var(--outline)}",
  // The head itself carries the one shared horizontal inset, so the name and its
  // actions sit inside the same gutter as every other leaf of the card.
  ".client-grid.engagement-detail [data-group-head],.engagement-detail [data-group-head]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);padding-block:var(--space-2);padding-inline:var(--space-4)}",
  // The name is the shrinkable track beside the actions: it gives up width and
  // wraps its own words, while the compact action group keeps its width, so all
  // four reference names still fit with their actions at 1366 px. The phone rule
  // below still stacks the two.
  ".engagement-detail [data-group-head]>h3{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;overflow-wrap:anywhere;font-size:var(--size-md);line-height:var(--line-height-tight)}",
  ".engagement-detail [data-group-head] .header-actions{flex:0 0 auto;min-width:0;max-width:100%}",
  ".engagement-detail [data-group-head] .level{font-size:var(--size-xs);font-weight:var(--weight-bold);line-height:var(--line-height-tight);color:var(--muted);text-transform:uppercase;letter-spacing:.08em}",
  // Project totals lead the group: one caption over the four labelled counts
  // and the open-item phrase beside it, on the tinted inset surface.
  ".engagement-detail [data-tally-block=project]{background:var(--surface-muted);padding-block:var(--space-2)}",
  ".engagement-detail [data-tally-block]{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:var(--space-1) var(--space-2);padding-block:var(--space-2)}",
  ".engagement-detail [data-tally-block]>:is(h3,p),[data-tally-block] ul.counts{grid-column:1/-1}",
  ".engagement-detail [data-tally-block]>h4{font-size:var(--size-sm);font-weight:var(--weight-bold);line-height:var(--line-height);margin:var(--space-0)}",
  ".engagement-detail [data-tally-block]>:is(h3,h4)+[data-tally]{grid-column:2;grid-row:1;justify-self:end;font-size:var(--size-xs);color:var(--muted)}",
  ".engagement-detail [data-tally]~ul.counts{margin-top:var(--space-1)}",
  // A history band: one wrapping toolbar strip carrying the family title, its
  // visible quantity and the counted switch, separated by a hairline so the
  // count reads apart from the words of the title. The engagement again states
  // the family band on its own toolbar so project heads and tally bands stay
  // distinct from the family toolbars around them.
  ".engagement-detail [data-group-toolbar]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);padding-block:var(--space-1);padding-inline:var(--space-4);background:var(--surface-muted);border-block:1px solid var(--divider)}",
  ".engagement-detail [data-group-toolbar]>:is(h2,h3,h4){flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:var(--space-2);font-size:var(--size-xs);font-weight:var(--weight-bold);line-height:var(--line-height);color:var(--muted);margin:var(--space-0);overflow-wrap:anywhere}",
  ".engagement-detail [data-record-panel=Work] [data-history-switch]{margin-left:auto;margin-right:var(--space-0);min-width:0;max-width:100%}",
  ".engagement-detail [data-record-panel=Work] [data-history-switch] button{margin-top:var(--space-0);margin-bottom:var(--space-0)}",
  ".engagement-detail [data-record-panel=Work] [data-history-period]{margin-top:var(--space-2);min-width:0}",
  ".engagement-detail [data-record-panel=Work] [data-history-period]>summary{padding-left:var(--space-4);padding-right:var(--space-4);min-height:32px;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-semibold);cursor:pointer}",
  ".engagement-detail [data-record-panel=Work] [data-history-period]>ul[data-row-list]>li.row{padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".engagement-detail [data-record-panel=Work] [data-finished-line]{font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--success-text)}",
  ".engagement-detail [data-record-panel=Work] [data-history-period=earlier] [data-finished-line]{color:var(--muted);font-weight:var(--weight-regular)}",
  ".engagement-detail [data-record-panel=Work] .history{padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--space-0);background:var(--surface);margin-top:var(--space-2)}",
  ".engagement-detail .quantity{padding-left:var(--space-2);border-left:1px solid var(--outline);color:var(--text);font-variant-numeric:tabular-nums}",
  ".engagement-detail [data-tally-block]>:is(h3,h4){border-block:0;font-size:var(--size-sm);color:var(--text)}",
  ".engagement-detail section>p{padding-block:var(--space-2);color:var(--muted);margin:var(--space-0)}",
  // Work and Meetings share a top.
  ".engagement-detail>.section,.project-detail>.section{align-self:start;margin-top:var(--space-0)}",
  // The standalone project page takes the engagement page's own composition
  // without touching the engagement's rules: the Details, Work and Meetings
  // panels each state one content inset on the elements that hold content --
  // the objectives value, the tally caption, its four columns and the
  // open-item sentence, each nested history heading and each row -- and never
  // on the wrappers between them, so the shared card gutter is counted once on
  // each side of every card at every breakpoint. The longhands are stated so
  // that no shared shorthand leaves one side of a heading at the card gutter
  // while the other takes the content inset.
  ".client-grid.project-detail>.section{padding-left:var(--space-0);padding-right:var(--space-0)}",
  ".client-grid.project-detail>.section>:is(section,[data-tally-block]){padding-left:var(--space-0);padding-right:var(--space-0);padding-top:var(--space-2);padding-bottom:var(--space-2);margin-top:var(--space-0);margin-bottom:var(--space-0);border-top:1px solid var(--divider)}",
  ".client-grid.project-detail>.section>:is(section,[data-tally-block])>:is(h2,h3,p,dl,ul){padding-left:var(--space-4);padding-right:var(--space-4);margin-left:var(--space-0);margin-right:var(--space-0)}",
  ".client-grid.project-detail>.section>:is(section,[data-tally-block])>ul.rows{padding-left:var(--space-0);padding-right:var(--space-0)}",
  ".client-grid.project-detail>.section>:is(section,[data-tally-block])>ul.rows>li.row{padding-left:var(--space-4);padding-right:var(--space-4)}",
  // The Meetings history takes no gutter of its own, so its rows sit at the
  // same one content inset as the Work rows beside them: the shared
  // first-child gutter is cancelled on the list and each direct row states the
  // inset, rather than the shared gutter and the row padding being added.
  ".client-grid.project-detail>[data-record-panel=Meetings]>ul[data-row-list]{padding-left:var(--space-0);padding-right:var(--space-0)}",
  ".client-grid.project-detail>[data-record-panel=Meetings]>ul[data-row-list]>li.row{padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".client-grid.project-detail>.section>:is(h2,dl,p){padding-left:var(--space-4);padding-right:var(--space-4);margin-left:var(--space-0);margin-right:var(--space-0)}",
  // A project card's own head owns its one inset: the icon tile, the heading
  // and the trailing action group all sit inside that inset, so the heading's
  // text begins at the same edge as the rows beneath it and the tile keeps its
  // engagement gap to the heading. Only Details, Work and Meetings take the
  // project inset; Record management keeps the shared header treatment.
  ".client-grid.project-detail>:is([data-record-panel=Details],[data-record-panel=Work],[data-record-panel=Meetings])>[data-panel-head]{padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".client-grid.project-detail .panelhead>h2{min-width:0;overflow-wrap:anywhere}",
  // The two project header action groups follow the engagement's wrapping,
  // baseline-aligned group with its trailing placement and its compact gaps,
  // wide enough that a text destination never runs straight into the filled
  // Add beside it, so both cards' controls line up on one edge in either theme.
  ".client-grid.project-detail .header-actions{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3);min-width:0;margin-left:auto}",
  // No link brings an extra vertical step into its group: the standalone action
  // margins are reset on every control, the filled Add keeps its own 44 px
  // target, and the secondary destinations carry the compact accent styling
  // before and after a visit, as the engagement's do.
  ".client-grid.project-detail .header-actions>.ui-link{margin-top:var(--space-0);margin-bottom:var(--space-0);margin-left:var(--space-0);margin-right:var(--space-0)}",
  // Two controls in one group stay visibly apart: a destination that follows
  // another in the same group takes one compact inline step of its own, so the
  // quieter text link never runs straight into the filled Add beside it. The
  // group's leading and trailing edges are unchanged.
  ".client-grid.project-detail .header-actions>:is(.ui-link,.action-primary,.action-secondary)+:is(.ui-link,.action-primary,.action-secondary){margin-left:var(--space-2)}",
  ".client-grid.project-detail .header-actions .ui-link:not(.action-primary){display:inline-flex;align-items:center;gap:var(--space-1);padding-top:var(--space-1);padding-bottom:var(--space-1);padding-left:var(--space-0);padding-right:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:var(--line-height);color:var(--accent);min-height:24px;max-width:100%;overflow-wrap:anywhere;text-decoration:none}",
  ".client-grid.project-detail .header-actions .ui-link:not(.action-primary):link,.client-grid.project-detail .header-actions .ui-link:not(.action-primary):visited{color:var(--accent)}",
  ".client-grid.project-detail .header-actions .action-primary{margin-top:var(--space-0);margin-bottom:var(--space-0);flex:0 1 auto;min-width:44px}",
  // The four labelled counts keep the shared project tracks: four shrinkable
  // columns, tabular figures above each written status and the shared tones.
  ".client-grid.project-detail ul.counts[data-count-scope]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-1) var(--space-2);margin-top:var(--space-2);margin-bottom:var(--space-0);padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".client-grid.project-detail ul.counts[data-count-scope] li{display:flex;flex-direction:column;align-items:flex-start;gap:var(--space-1);min-width:var(--space-0);max-width:100%}",
  ".client-grid.project-detail ul.counts[data-count-scope] .badge{text-wrap:wrap;white-space:normal;overflow-wrap:break-word;word-break:normal;padding:var(--space-0)}",
  ".client-grid.project-detail ul.counts li>strong{font-size:var(--size-md);font-weight:var(--weight-bold);line-height:var(--line-height-tight);font-variant-numeric:tabular-nums}",
  // Each populated nested history keeps its own internal separators; only the
  // last row of each history drops its bottom rule, because the following
  // group's existing top border supplies the one boundary between them and the
  // final history closes inside the rounded card without a second rule.
  ".client-grid.project-detail>[data-record-panel=Work]>section>ul[data-row-list]>li.row:last-child{border-bottom:var(--space-0) solid var(--divider)}",
  // The project work families: each family's marked head is one wrapping row
  // carrying the family heading and its counted switch, aligned on the same
  // content inset as the rows beneath it, and the switch resets the shared
  // button margin so the control sits in the band rather than below it.
  ".client-grid.project-detail>[data-record-panel=Work]>section>[data-group-head]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);min-width:0;padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".client-grid.project-detail>[data-record-panel=Work]>section>[data-group-head]>h2{flex:1 1 auto;min-width:0;margin:var(--space-0);overflow-wrap:anywhere}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-switch]{margin-left:auto;margin-right:var(--space-0);min-width:0;max-width:100%}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-switch] button{margin-top:var(--space-0);margin-bottom:var(--space-0)}",
  // The revealed history sits at the same content inset as the active rows:
  // each period bar and each revealed row states its own inset, and a
  // finished row's separate date line is quiet text inside the composed row.
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-period]{margin-top:var(--space-2);min-width:0}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-period]>summary{padding-left:var(--space-4);padding-right:var(--space-4);min-height:32px;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-semibold);cursor:pointer}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-period]>ul[data-row-list]>li.row{padding-left:var(--space-4);padding-right:var(--space-4)}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-finished-line]{font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--success-text)}",
  ".client-grid.project-detail>[data-record-panel=Work] [data-history-period=earlier] [data-finished-line]{color:var(--muted);font-weight:var(--weight-regular)}",
  // A revealed family's active rows keep the panel's one inset at the phone
  // width exactly like its history rows do, and a finished task's calendar
  // date still starts at the title's leading edge beneath the deadline wrapper
  // the history renders it in.
  ".client-grid.project-detail>[data-record-panel=Work] .history{padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--space-0);background:var(--surface);margin-top:var(--space-2)}",
  ".client-grid li.row{display:block;border-top:1px solid var(--divider);padding:var(--space-3) var(--space-2);min-width:0}",
  ".client-grid li.row:first-child{border-top:var(--space-0) solid var(--divider)}",
  ".client-grid .row-content{display:flex;flex-direction:column;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .rowtop{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-2);min-width:0}",
  ".client-grid .rowtop .target{flex:1 1 auto;min-width:0;font-weight:var(--weight-semibold);overflow-wrap:anywhere}",
  ".client-grid .rowtop .target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".client-grid .rowtop .pencil-edit{margin-left:auto;flex:0 0 auto}",
  ".client-grid .facts{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-3);font-size:var(--size-xs);color:var(--muted);min-width:0}",
  ".client-grid .facts .owner{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .facts .priority{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .facts .priority .ico{width:14px;height:14px}",
  ".client-grid .facts .priority.high{color:var(--danger-text)}",
  ".client-grid .facts .date{display:inline-flex;align-items:center;gap:var(--space-1);margin-left:auto;padding-left:var(--space-2);min-width:0;overflow-wrap:anywhere}",
  ".client-grid .facts .date .ico{width:14px;height:14px}",
  ".client-grid .urgency{margin:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);text-align:right;min-width:0}",
  ".client-grid .urgency.late{color:var(--danger-text)}",
  ".client-grid .urgency.soon{color:var(--info-text)}",
  // One meeting row: the month-and-day tile beside the linked title over its
  // readable date, with the meeting's own pencil at the far end.
  ".client-meeting-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:var(--space-1) var(--space-3);min-width:0}",
  ".client-meeting-row>.daybox{display:flex;flex-direction:column;align-items:center;justify-content:center;width:44px;height:44px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  ".client-meeting-row>.daybox small{font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.06em;line-height:var(--line-height-tight)}",
  ".client-meeting-row>.daybox b{font-size:var(--size-base);font-weight:var(--weight-bold);line-height:var(--line-height-tight);font-variant-numeric:tabular-nums}",
  ".client-meeting-row>.meeting-text{display:flex;flex-direction:column;gap:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".client-meeting-row>.meeting-text>.target{font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".client-meeting-row>.meeting-text>.target>a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".client-meeting-row>.meeting-text>small{color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".client-meeting-row>.pencil-edit{margin-left:auto;flex:0 0 auto}",
  ".client-grid .section>.rows>li.row{display:block}",
  // The client Work stack's remembered history: both cards carry one counted
  // switch in their heading bar, between the heading and the trailing Add
  // action, aligned on one row and taking the free width so the two switches of
  // the stack begin at the same edge. Its inherited button margin is reset so
  // the control sits in the band rather than below it, and a phone width gives
  // the switch its own aligned row beneath the heading.
  ".client-pair.client-pair.client-grid .panelhead [data-history-switch]{flex:1 1 auto;margin:var(--space-0) auto var(--space-0) var(--space-0);min-width:0;max-width:100%}",
  ".client-pair.client-pair.client-grid .panelhead [data-history-switch] button{margin-top:var(--space-0);margin-bottom:var(--space-0)}",
  ".client-pair.client-grid [data-work-group] .panelhead{flex-wrap:wrap}",
  // The client Work items header owns the only client creation action: the
  // counted Show closed switch first, then the filled plus Add work item link,
  // grouped in one non-wrapping action row that shares the heading's row at a
  // desktop width and takes the second row beneath the icon and heading on a
  // phone, where the switch and the link still fit side by side because both
  // controls take compact local inline padding and gaps while keeping their
  // 44 px targets. Narrower widths than a phone let the group wrap instead of
  // overflowing. The position orients the compact rules above the generic
  // heading switch rule without depending on source order.
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead{gap:var(--space-2);min-width:0}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead h2{font-size:var(--size-md);line-height:var(--line-height-tight);flex:0 0 auto;min-width:0}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--space-1) var(--space-2);margin-left:auto;min-width:0;max-width:100%;flex:0 1 auto}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]>form{margin:var(--space-0);min-width:0;flex:0 1 auto}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions] [data-history-switch]{flex:0 1 auto;margin:var(--space-0);min-width:0}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions] .history-toggle{flex:0 1 auto;gap:var(--space-1);padding-inline:var(--space-1);font-size:var(--size-sm);line-height:var(--line-height-tight)}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]>.primary-add{flex:0 1 auto;margin:var(--space-0);min-height:44px;min-width:44px;gap:var(--space-1);padding-inline:var(--space-2);font-size:var(--size-sm);line-height:var(--line-height-tight)}",
  ".client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]>.primary-add .ico{width:16px;height:16px}",
  "@media (max-width:760px){.client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead{padding-inline:var(--space-2);gap:var(--space-1) var(--space-2)}.client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]{flex-basis:100%;flex-wrap:wrap;justify-content:space-between;margin:var(--space-0);gap:var(--space-1) var(--space-2)}}",
  "@media (max-width:360px){.client-pair.client-pair.client-grid [data-work-group=work-items] .panelhead [data-header-actions]{justify-content:flex-start;flex-wrap:wrap}}",
  // One open category band: an icon-led heading on the quiet inset surface of
  // the mockup, spanning the card with the card's own gutter, followed by that
  // category's rows.
  ".client-pair.client-pair.client-grid .kind-title{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0) var(--space-4);padding:var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height);color:var(--text);background:var(--surface-muted);border-radius:var(--radius-control);min-width:0;overflow-wrap:anywhere}",
  ".client-pair.client-pair.client-grid .kind-title .ico{width:16px;height:16px;flex:0 0 auto;color:var(--muted)}",
  ".client-pair.client-pair.client-grid .section>.panelhead+[data-work-group]{padding:var(--space-0)}",
  ".client-pair.client-grid [data-work-group]{min-width:0}",
  // The revealed history sits at the card's own content inset: one period
  // panel inside the gutter, each period bar and each revealed row stated on
  // that same edge, and the finished date line quiet text inside the row.
  ".client-pair.client-pair.client-grid .history{margin:var(--space-2) var(--space-4) var(--space-3);padding:var(--space-0);border:var(--space-0) solid var(--divider);border-radius:var(--space-0);background:var(--surface);min-width:0}",
  ".client-pair.client-pair.client-grid .history .history-period>summary{padding:var(--space-2);border-radius:var(--radius-control);min-height:32px}",
  ".client-pair.client-pair.client-grid .history [data-row-list]>li.row{padding-inline:var(--space-2)}",
  ".client-pair.client-pair.client-grid .history .history-finished{display:block;margin-top:var(--space-1);font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--success-text)}",
  ".client-pair.client-pair.client-grid .history [data-history-period=earlier] .history-finished{color:var(--muted);font-weight:var(--weight-regular)}",
  "@media (max-width:760px){.client-pair.client-pair.client-grid .panelhead [data-history-switch]{flex-basis:100%;margin:var(--space-1) var(--space-0) var(--space-0)}.client-pair.client-pair.client-grid .kind-title{margin-inline:var(--space-2)}.client-pair.client-pair.client-grid .history{margin-inline:var(--space-2)}}",
  // At a desktop width the client container is a plain flow root and its two
  // upper cards start side by side: Profile floats left and Work clears back
  // under it, Engagements floats right. Meetings is the one continuation that
  // does not float: it stays in normal flow after both floats, clears right and
  // takes the right-hand width with an automatic leading margin, so it begins
  // directly beneath whichever right-hand column ends first instead of being
  // held down by the earlier left float. The four children are half the
  // container minus half the gutter and every track shrinks, so each column
  // grows to its own content and the shared record grid (other pages) keeps its
  // own two tracks here.
  "@media (min-width:901px){.client-grid{gap:var(--space-6)}.client-pair{display:flow-root}.client-pair>*{width:calc(50% - var(--space-2));float:left;margin-bottom:var(--space-4);min-width:0}.client-pair>#profile,.client-pair>.client-work-area{clear:left}.client-pair>[data-panel=engagements]{float:right;clear:right;margin-left:var(--space-4)}.client-pair>.client-meeting-area{float:none;clear:right;margin-left:auto}.record-grid:not(.detail-single){grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}",
  // The banner's contour artwork: the reference's 40% width, its negative 8%
  // right offset and the composited --featured-line stroke, decorative and
  // clipped to the hero behind every word.
  ".client-hero .waves{position:absolute;right:-8%;top:0;width:40%;height:100%;pointer-events:none;fill:none;stroke:var(--featured-line);stroke-width:1}",
  // A generous banner: 172 px tall at rest, a 72 px initials tile, a client-only
  // heading token near the reference's 41 px and a name that wraps rather than
  // widening the banner.
  ".client-hero{position:relative;overflow:clip;min-height:10.75rem;padding:var(--space-6) var(--space-6);gap:var(--space-4) var(--space-6);align-items:center}",
  ".client-hero>*:not(.waves){position:relative;z-index:1}",
  // The initials tile takes the reference's pale lavender ground and dark
  // indigo letters in both themes, through a client-specific token pair so the
  // shared semantic information colours elsewhere are untouched.
  ".client-hero .hero-initial{display:flex;align-items:center;justify-content:center;width:4.5rem;height:4.5rem;border-radius:var(--radius-panel);background:var(--client-initial-bg);color:var(--client-initial-text);font-weight:var(--weight-bold);font-size:var(--size-lg);letter-spacing:var(--tracking-heading);flex:0 0 auto}",
  ".client-hero h1{font-size:var(--size-h1-client);font-weight:var(--weight-bold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);min-width:0;overflow-wrap:anywhere}",
  // The border uses --focus-rail so the control edge clears 3:1 against the
  // banner while the decorative contours stay subdued. The control itself takes
  // the light surface with the reading ink, including after a visit, and keeps a
  // readable hover and the shared visible focus outline.
  ".client-hero>.action-secondary{display:inline-flex;align-items:center;gap:var(--space-1);border:1px solid var(--focus-rail);background:var(--surface);color:var(--text);margin-top:var(--space-0)}",
  ".client-hero>.action-secondary:link,.client-hero>.action-secondary:visited{color:var(--text)}",
  ".client-hero>.action-secondary:hover,.client-hero>.action-secondary:focus-visible{background:var(--surface-muted);color:var(--text)}",
  ".client-hero>.action-secondary .ico{width:15px;height:15px}",
  // The board destination is the anchor itself, carrying the board glyph, the
  // readable label and the forward arrow: one focus stop, one wrapping unit.
  ".client-jump a.board-link{margin-left:auto;display:inline-flex;align-items:center;gap:var(--space-2);color:var(--accent);min-width:0;max-width:100%;flex-wrap:nowrap}",
  ".client-jump a.board-link:link,.client-jump a.board-link:visited{color:var(--accent)}",
  ".client-jump a.board-link:hover,.client-jump a.board-link:focus-visible{background:var(--surface-muted);color:var(--accent);text-decoration:underline}",
  ".client-jump a.board-link>.ico{width:16px;height:16px}",
  ".client-jump a.board-link>span{min-width:0;overflow-wrap:anywhere}",
  // The record titles both client-profile grids print — the engagement and
  // project names and the task, meeting and decision titles in their rows —
  // take the theme's reading ink at rest and after a visit, so a stored name
  // reads as the page's own text rather than as a coloured link. The accent
  // hover, the hover underline and the shared focus outline are unchanged.
  ".client-pair .eng-title a,.client-pair .target a,.client-pair .record h3 a{color:var(--text)}",
  ".client-pair .eng-title a:link,.client-pair .eng-title a:visited,.client-pair .target a:link,.client-pair .target a:visited,.client-pair .record h3 a:link,.client-pair .record h3 a:visited{color:var(--text)}",
  ".client-pair .eng-title a:hover,.client-pair .target a:hover,.client-pair .record h3 a:hover,.client-pair .eng-title a:focus-visible,.client-pair .target a:focus-visible,.client-pair .record h3 a:focus-visible{color:var(--accent)}",
  // The desktop Profile takes the reference's proportional label and value
  // tracks with a shrinkable value column: the value starts a fixed share of
  // the card in from the label start, the adjoining cell borders stay
  // continuous, and a long value still wraps inside its own row.
  "@media (min-width:901px){.client-pair .profile>dl{grid-template-columns:minmax(0,.6fr) minmax(0,1.4fr);column-gap:var(--space-2)}}",
  // The five record detail pages: one light header card carrying the family's
  // glyph and written label, the shell's own h1, the record's facts as divided
  // label-over-value rows and its visible family-specific Edit action. It shares
  // the panel surface the cards below it use, so the page opens on one quiet
  // card rather than a second featured hero.
  ".record-header{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:start;gap:var(--space-2) var(--space-4);background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-4);margin:var(--space-4) 0;min-width:0}",
  ".record-header .head-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
  ".record-header .head-icon .ico{width:16px;height:16px}",
    // A task record's header carries the task list's own status symbol in the
    // leading header slot, so the title states the stored status: the same
    // rounded tile footprint, and the list's neutral, information, warning and
    // success token pairs scoped to the record header alone, with the Done
    // tick stroked in the theme surface so it reads against its filled disk.
    ".record-header .task-glyph{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text);flex:0 0 auto}",
    ".record-header .task-glyph .ico{width:16px;height:16px;stroke-width:2}",
    ".record-header .task-glyph[data-icon=circle]{color:var(--muted);background:var(--surface-muted)}",
    ".record-header .task-glyph[data-icon=pause]{color:var(--warning-text);background:var(--warning-bg)}",
    ".record-header .task-glyph[data-icon=circle-check]{color:var(--success-text);background:var(--success-bg)}",
    ".record-header .task-glyph[data-icon=circle-check] .tick{stroke:var(--surface)}",
  ".record-header .client-head-text{min-width:0}",
  ".record-header .client-type{margin:var(--space-0);font-size:var(--size-xs);font-weight:var(--weight-semibold);text-transform:uppercase;letter-spacing:.13em;color:var(--muted)}",
  ".record-header h1{margin:var(--space-1) 0 var(--space-2);font-size:var(--size-lg);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);color:var(--text);min-width:0;overflow-wrap:anywhere}",
  ".record-header .record-facts{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);column-gap:var(--space-4);margin:var(--space-0);font-size:var(--size-sm);min-width:0}",
  ".record-header .record-facts dt{font-weight:var(--weight-semibold);color:var(--muted);border-top:1px solid var(--divider);padding:var(--space-2) var(--space-0) var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".record-header .record-facts dd{margin:var(--space-0);border-top:1px solid var(--divider);padding:var(--space-2) var(--space-0) var(--space-1);min-width:0;overflow-wrap:anywhere;color:var(--text);font-variant-numeric:tabular-nums}",
  ".record-header .record-facts dt:first-of-type,.record-header .record-facts dd:first-of-type{border-top:var(--space-0) solid var(--divider)}",
  ".record-header>.record-edit{margin:var(--space-0);justify-self:end;overflow-wrap:anywhere}",
  ".record-header>.record-edit .ico{width:15px;height:15px}",
  // The engagement header's action group: the filled play Start timer beside
  // the pencil Edit engagement disclosure, in that read order, wrapping as a
  // pair on a phone. The rate controls in Details are a two-column pair above
  // the existing-entries note and Save changes row; the edit popover reuses the
  // shared dialog frame and its two-column field grid.
  ".record-header>.record-actions,.client-hero>.record-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--space-2);justify-self:end;min-width:0;max-width:100%}",
  ".record-header>.record-actions .tw-trigger,.client-hero>.record-actions .tw-trigger,.record-header>.record-actions .record-edit,.client-hero>.record-actions .record-edit{display:inline-flex;align-items:center;gap:var(--space-1);min-height:44px;padding:var(--space-1) var(--space-3);font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:var(--line-height);border-radius:var(--radius-control);max-width:100%}",
  ".record-header>.record-actions .tw-trigger,.client-hero>.record-actions .tw-trigger{background:var(--accent);color:var(--on-accent);border:1px solid var(--accent)}",
  ".record-header>.record-actions .tw-trigger:hover,.client-hero>.record-actions .tw-trigger:hover{background:var(--surface-muted);color:var(--accent)}",
  ".record-header>.record-actions .record-edit:hover,.client-hero>.record-actions .record-edit:hover{background:var(--surface-muted)}",
  ".record-header>.record-actions .record-edit,.client-hero>.record-actions .record-edit{background:var(--surface);color:var(--text);border:1px solid var(--control-border)}",
  ".record-header>.record-actions .ico,.client-hero>.record-actions .ico{width:15px;height:15px;flex:none}",
  ".section .billing{display:flex;flex-direction:column;gap:var(--space-3);margin:var(--space-3) 0 0;padding:var(--space-0);border:var(--space-0) solid var(--divider)}",
  ".section .billing .rate-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-3);min-width:0}",
  ".section .billing label{display:block;font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted)}",
  "[data-record-panel=Details] [data-engagement-terms]{padding:var(--space-0) var(--space-4) var(--space-4)}",
  "[data-engagement-terms] .rate-fields{gap:var(--space-4)}",
  "[data-engagement-terms] .rate-note{padding-top:var(--space-3);border-top:1px solid var(--divider)}",
  "[data-engagement-terms] input[type=text], [data-engagement-terms] select{padding-left:var(--space-3)}",
  ".section .billing input,.section .billing select{display:block;width:100%;min-width:0;min-height:44px;margin-top:var(--space-1);padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".section .billing .rate-note{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);min-width:0}",
  ".section .billing .rate-note p{margin:var(--space-0);font-size:var(--size-sm);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".section .billing .rate-note button{margin-left:auto;display:inline-flex;align-items:center;gap:var(--space-1);min-height:44px;padding:var(--space-1) var(--space-3);font-size:var(--size-xs);font-weight:var(--weight-semibold)}",
  ".tw-dialog .tw-sub{margin:var(--space-0);font-size:var(--size-sm);color:var(--muted);overflow-wrap:anywhere}",
  ".record-grid>.grid-span-last{grid-column:1/-1}",
  ".record-grid>.section.plain>.panelhead>.head-icon{display:none}",
  // A task detail stacks its own sections across the grid's full width: the
  // summary, context, notes and record management each read as one band.
  ".record-grid.task-detail{grid-template-columns:minmax(0,1fr)}",
  ".record-grid.task-detail>*{grid-column:1/-1;min-width:0}",
  // The Notes panel: the heading row carries its count beside the title and
  // the descending-order mark at the trailing edge, above one full-width
  // composer row and a connected vertical timeline of dated notes.
  ".record-grid>.section[data-record-panel=Notes]{border-top:2px solid var(--divider);padding-top:var(--space-4);min-width:0}",
  ".record-grid>.section[data-record-panel=Notes]>.panelhead{gap:var(--space-1) var(--space-2);min-width:0}",
  ".record-grid>.section[data-record-panel=Notes]>.panelhead>.note-meta{display:flex;flex:1 1 auto;align-items:center;gap:var(--space-2);min-width:0}",
  ".note-count{display:inline-flex;align-items:center;justify-content:center;min-width:26px;padding:var(--space-0) var(--space-2);font-size:var(--size-xs);color:var(--info-text);background:var(--info-bg);border-radius:var(--radius-control);line-height:20px}",
  ".note-order{display:inline-flex;align-items:center;gap:var(--space-1);margin-left:auto;font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".note-order .ico{width:16px;height:16px}",
  ".record-grid>.section[data-record-panel=Notes] .note-body{display:flex;flex-direction:column;gap:var(--space-2);min-width:0}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:var(--space-2) var(--space-4);width:100%;max-width:none;margin:var(--space-3) var(--space-0) var(--space-2);padding:var(--space-0);background:var(--surface);border:var(--space-0) solid var(--divider);border-radius:0;min-width:0}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer textarea{display:block;width:100%;min-width:0;height:68px;min-height:60px;padding:var(--space-2) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);line-height:var(--line-height);resize:vertical}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer textarea::placeholder{color:var(--muted)}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer textarea:user-invalid{border-color:var(--danger-text)}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer button[type=submit]{margin-top:var(--space-0);display:inline-flex;align-items:center;gap:var(--space-1);min-height:44px;padding:var(--space-2) var(--space-4);font-size:var(--size-sm);white-space:normal;max-width:100%;min-width:0;overflow-wrap:anywhere}",
  ".record-grid>.section[data-record-panel=Notes] form[data-form].note-composer button[type=submit] .ico{width:16px;height:16px}",
  ".record-grid>.section[data-record-panel=Notes] .note-error{display:none;grid-column:1/-1;margin:var(--space-0);color:var(--danger-text);font-size:var(--size-sm);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".record-grid>.section[data-record-panel=Notes] .note-composer textarea:user-invalid~.note-error{display:block}",
  ".record-grid>.section[data-record-panel=Notes] .note-empty{margin:var(--space-2) var(--space-0) var(--space-4);color:var(--muted);font-size:var(--size-sm)}",
  ".note-entries{list-style:none;margin:var(--space-0);padding:var(--space-0);min-width:0}",
  ".note-entries>li{position:relative;display:grid;grid-template-columns:132px minmax(0,1fr);align-items:start;gap:var(--space-4);padding:var(--space-4) var(--space-0) var(--space-4) var(--space-6);min-width:0}",
  ".note-entries>li::before{content:'';position:absolute;left:4px;top:22px;z-index:1;width:10px;height:10px;border-radius:50%;background:var(--surface);border:2px solid var(--control-border)}",
  ".note-entries>li:first-child::before{background:var(--accent);border-color:var(--accent);outline:4px solid var(--info-bg)}",
  ".note-entries>li:not(:last-child)::after{content:'';position:absolute;left:8px;top:27px;height:100%;width:2px;background:var(--divider)}",
  ".note-entries time{display:flex;flex-direction:column;gap:var(--space-0);min-width:0;font-size:var(--size-sm);color:var(--muted)}",
  ".note-entries time strong{color:var(--text);font-weight:var(--weight-semibold)}",
  ".note-entries>li:first-child time strong{color:var(--accent)}",
  ".note-entries p{margin:var(--space-0);padding-top:var(--space-0);min-width:0;max-width:68ch;white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--size-sm);line-height:var(--line-height)}",
  "@media (max-width:650px){.note-entries>li{grid-template-columns:minmax(0,1fr);gap:var(--space-1);padding:var(--space-4) var(--space-0) var(--space-3) var(--space-6)}.note-entries time{flex-direction:row;flex-wrap:wrap;gap:var(--space-1) var(--space-2)}.note-entries>li::before{top:19px}.note-entries>li:not(:last-child)::after{top:24px}.record-grid>.section[data-record-panel=Notes] form[data-form].note-composer{grid-template-columns:minmax(0,1fr);gap:var(--space-2);justify-items:stretch}.record-grid>.section[data-record-panel=Notes] form[data-form].note-composer textarea{min-height:78px}.record-grid>.section[data-record-panel=Notes] form[data-form].note-composer button[type=submit]{order:2;justify-content:center}.record-grid>.section[data-record-panel=Notes] .note-error{order:1}}",
  ...TRANSCRIPT_STYLES,
  ...TIMER_STYLES,
  ...TIME_EDITOR_STYLES,
  ...MANUAL_RATE_STYLES,
  ...INVOICE_PANEL_STYLES,
  ...TIME_COMPONENT_STYLES,
  // Home's weekly summary sits full width between the three attention tiles
  // and the agenda grid: it keeps the shared weekly panel's surface, header bar,
  // three desktop columns and dividers, and adds only the Home surface's own
  // spacing and the phone arrangement of the approved reference. The later
  // generic .panel padding is already overridden by the shared .tw-panel rule,
  // and the margin below separates it from both the tiles above and the grid
  // beneath it.
  "[data-week-panel=home]{margin:var(--space-0) var(--space-0) var(--space-4);padding:var(--space-0);min-width:0}",
  // Home scales each positive day against the drawing space left after its hour
  // and weekday labels and their gaps, so the shared 2 px floor that flattened
  // short fractional entries is removed there only. Time keeps that floor and
  // every other shared weekly-panel rule.
  "[data-week-panel=home] .tw-day:not([data-zero=true]) .tw-bar{min-height:0}",
  // The phone arrangement: the heading and its date range on the left with the
  // two actions beside them, the metric value beside its billable line with the
  // meter across the full width, seven readable bars and stacked shortcuts.

  "@media (min-width:901px){.detail-grid.hierarchy-detail{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.detail-grid.hierarchy-detail>.grid-span-last{grid-column:1/-1}.project-detail{grid-template-rows:max-content 1fr auto}.project-detail>[data-record-panel=Details]{grid-area:1/1}.project-detail>[data-record-panel=Work]{grid-area:1/2/3}.project-detail>[data-record-panel=Meetings]{grid-area:2/1}}",
  "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.content{padding:var(--space-0) var(--space-3) var(--space-8)}.tasks-table{min-width:0;width:100%;max-width:100%;display:block}.tasks-table>thead,.tasks-table>tbody{display:block;min-width:0;max-width:100%}.tasks-table>thead>tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-3);min-width:0}.tasks-table>thead>tr>th{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0) var(--space-0) var(--space-1);max-width:100%}.tasks-table>thead>tr>th.col-status,.tasks-table>thead>tr>th.col-owner{position:absolute;width:1px;height:1px;margin:0;padding:0;border:var(--space-0) solid var(--divider);clip:rect(0 0 0 0);clip-path:inset(50%)}.tasks-table>tbody>tr{display:grid;gap:var(--space-1) var(--space-3);min-width:0;max-width:100%;border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-0)}.tasks-table>tbody>tr>td{display:block;border-bottom:var(--space-0) solid var(--divider);padding:var(--space-0);min-width:0;max-width:100%;overflow-wrap:anywhere}.tasks-table .phone-label{display:block;font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--muted)}.client-header{grid-template-columns:auto minmax(0,1fr);align-items:start;gap:var(--space-2) var(--space-3)}.client-header>.action-secondary,.client-hero>.record-actions{grid-column:1/-1;justify-self:start}.client-hero{padding:var(--space-3);gap:var(--space-3)}.client-hero h1{font-size:var(--size-h1-phone)}.client-hero .hero-initial{width:50px;height:50px;font-size:var(--size-md);border-radius:var(--radius-control)}.client-jump{gap:var(--space-1) var(--space-2);margin:var(--space-2) 0 var(--space-3);padding:var(--space-0) var(--space-0) var(--space-2)}.client-jump a{padding:var(--space-2) var(--space-1)}.client-jump a.board-link{margin-left:auto;gap:var(--space-1);padding-right:var(--space-0)}.client-grid .project{padding:var(--space-2)}.record-header{grid-template-columns:auto minmax(0,1fr)}.record-header>.record-edit{grid-column:1/-1;justify-self:start}.record-header>.record-actions{grid-column:1/-1;justify-content:flex-start}.record-header .record-facts{grid-template-columns:minmax(0,1fr)}.record-header .record-facts dd{border-top:var(--space-0) solid var(--divider);padding-top:var(--space-0)}.stats{grid-template-columns:minmax(0,1fr)}.stat{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:var(--space-3);row-gap:var(--space-0);padding:var(--space-3) var(--space-4)}.stat-label{grid-column:1;grid-row:1}.stat .hint{grid-column:1;grid-row:2}.stat strong{grid-column:2;grid-row:1/span 2;justify-self:end;align-self:center;text-align:right}.stat .contour{width:45%}.source-facts,[data-passage-facts],.conflict-row{grid-template-columns:minmax(0,1fr)}.client-grid .section>.panelhead+*{padding:var(--space-0) var(--space-2)}.client-grid .engagement-content{padding:var(--space-2)}.client-grid .project{padding:var(--space-2);margin-block:var(--space-2)}.client-grid li.row{padding:var(--space-2) var(--space-2)}.client-grid ul.counts[data-count-scope=project]{grid-template-columns:repeat(4,minmax(max-content,1fr));gap:var(--space-1) var(--space-2)}.client-grid ul.counts[data-count-scope=project] li{min-width:max-content}.client-grid .facts{column-gap:var(--space-2);row-gap:var(--space-1)}.client-grid .facts .badge{padding:var(--space-0) var(--space-1)}.client-grid .facts .date{padding-left:var(--space-0);margin-left:auto;gap:var(--space-1);flex-wrap:nowrap;text-wrap:nowrap}.client-grid .facts .date>time{text-wrap:nowrap}.row-content>.facts{column-gap:var(--space-2);row-gap:var(--space-1)}.row-content>.facts .date{padding-left:var(--space-0);gap:var(--space-1);flex-wrap:nowrap;text-wrap:nowrap}.row-content>.facts .date>time{text-wrap:nowrap}.engagement-detail ul.counts[data-count-scope]{grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-1) var(--space-1);padding-inline:var(--space-3)}.engagement-detail ul.counts[data-count-scope] .badge{padding:var(--space-0)}.engagement-detail [data-project-empty] [data-tally-block=project]{display:none}.engagement-detail ul.counts[data-count-scope] li{min-width:var(--space-0);max-width:100%}.engagement-detail>.section>section,.client-grid.engagement-detail .group-head,.engagement-detail [data-tally-block],.engagement-detail [data-group-head]{padding-inline:var(--space-0)}.client-grid.engagement-detail :is(section>:is(h2,h3,h4,p),[data-tally-block]>:is(h3,p,h4),[data-group-head]>:is(h3,.header-actions),ul.counts[data-count-scope],li.row){padding-inline:var(--space-3)}.engagement-detail>.section>[data-tally-block]>:is(h3,p){padding-inline:var(--space-3)}.engagement-detail [data-group-toolbar]{padding-inline:var(--space-3)}.engagement-detail :is(.panelhead,[data-group-head]){flex-wrap:wrap;row-gap:var(--space-2)}.engagement-detail .header-actions.tools{flex-basis:100%;width:100%;margin-left:var(--space-0)}.engagement-detail .header-actions.tools>:is(.ui-link,.action-primary,.action-secondary){flex:1 1 auto;padding-inline:var(--space-2);white-space:normal}.engagement-detail [data-group-head]>h3{flex:1 1 100%}.client-grid.engagement-detail li.row{padding-inline:var(--space-3)}.client-grid.project-detail>.section>:is(section,[data-tally-block])>:is(h2,h3,p,dl,ul){padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>.section>:is(section,[data-tally-block])>ul.rows{padding-left:var(--space-0);padding-right:var(--space-0)}.client-grid.project-detail>.section>:is(section,[data-tally-block])>ul.rows>li.row{padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>.section>:is(h2,dl,p){padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail ul.counts[data-count-scope]{grid-template-columns:repeat(4,minmax(0,1fr));padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail ul.counts[data-count-scope] li{min-width:var(--space-0)}.client-grid.project-detail ul.counts[data-count-scope] .badge{text-wrap:wrap;white-space:normal;overflow-wrap:break-word;word-break:normal}.client-grid.project-detail .header-actions{margin-left:auto;gap:var(--space-1) var(--space-3)}.client-grid.project-detail>:is([data-record-panel=Details],[data-record-panel=Work],[data-record-panel=Meetings])>[data-panel-head]{padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>[data-record-panel=Meetings]>ul[data-row-list]>li.row{padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>[data-record-panel=Work]>section>[data-group-head]{padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>[data-record-panel=Work] [data-history-period]>summary,.client-grid.project-detail>[data-record-panel=Work] [data-history-period]>ul[data-row-list]>li.row{padding-left:var(--space-2);padding-right:var(--space-2)}.client-grid.project-detail>[data-record-panel=Work] [data-history-switch]{margin-left:var(--space-0)}.client-grid.project-detail>[data-record-panel=Work] .history{padding:var(--space-0);margin-top:var(--space-2)}.section .billing .rate-fields{grid-template-columns:minmax(0,1fr)}.section .billing .rate-note button{margin-left:var(--space-0)}[data-record-panel=Details] [data-engagement-terms]{padding:var(--space-0) var(--space-3) var(--space-3)}}",
  // The project's Tasks history is an inline-size query container. At the
  // desktop width the deadline wrapper generates no box at all, so the date
  // keeps the trailing edge of the facts line with its urgency on the full
  // line beneath it, right-aligned: the same arrangement every other caller
  // of the composed row already has. Every rule here is scoped to the marked
  // project task list, so the client, engagement and work-item presentations
  // are untouched.
  ".client-grid.project-detail ul.task-list{container-type:inline-size}",
  ".client-grid.project-detail ul.task-list .deadline{display:contents}",
  ".client-grid.project-detail ul.task-list .urgency{flex-basis:100%;margin:var(--space-0);text-align:right}",
  ".client-grid.project-detail ul.task-list .owner{min-width:0;overflow-wrap:anywhere}",
  // When the list itself is narrow (the approved 465 px breakpoint), the
  // deadline moves above the owner, priority and status as one full-width,
  // left-aligned line under the title: the calendar glyph and the tabular
  // date stay together, an urgency that fits rides beside the date as one
  // tinted badge, and an urgency that does not fit wraps as a whole below it.
  // The status is pushed to the trailing edge of the lower facts line, titles
  // and owner names wrap rather than clip, and the pencil keeps its own space.
  "@container (max-width:465px){.client-grid.project-detail ul.task-list .row{padding-block:var(--space-3)}.client-grid.project-detail ul.task-list .rowtop{align-items:center;gap:var(--space-1)}.client-grid.project-detail ul.task-list .facts{margin:var(--space-0);row-gap:var(--space-1);column-gap:var(--space-2)}.client-grid.project-detail ul.task-list .deadline{order:-1;width:100%;display:flex;align-items:center;flex-wrap:wrap;gap:var(--space-1) var(--space-2);color:var(--text);font-size:var(--size-sm);font-weight:var(--weight-semibold);line-height:var(--line-height-badge)}.client-grid.project-detail ul.task-list .deadline .date{margin:var(--space-0);padding-left:var(--space-0);gap:var(--space-1);flex-wrap:nowrap;color:var(--text)}.client-grid.project-detail ul.task-list .deadline .date .ico{color:var(--muted)}.client-grid.project-detail ul.task-list .deadline .urgency{flex:0 0 auto;line-height:var(--line-height-badge);border-radius:var(--radius-badge);padding:var(--space-0) var(--space-1);text-align:center;text-wrap:nowrap}.client-grid.project-detail ul.task-list .deadline .urgency.soon{background:var(--info-bg)}.client-grid.project-detail ul.task-list .deadline .urgency.late{background:var(--danger-bg)}.client-grid.project-detail ul.task-list [data-fact=status]{margin-left:auto}}",
  "@container (min-width:345px) and (max-width:465px){.client-grid.project-detail ul.task-list .owner{min-width:108px}}",
  // The Due page's own composition follows the approved Due reference: the
  // heading and its one primary Add task share a row above the introduction,
  // and the summary beneath pairs the Filter panel with the featured Due soon
  // calendar -- calendar first on a phone, filter left on a desktop. Every
  // rule here is scoped to a Due-owned class, so no other surface inherits it.
  ".due-head{display:flex;flex-direction:column;gap:var(--space-2);min-width:0}",
  ".due-head-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2) var(--space-3);min-width:0}",
  ".due-head-row>h1{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".due-start{margin:var(--space-0);min-width:0;flex:0 1 auto}",
  ".due-intro{margin:var(--space-0);color:var(--muted);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".due-summary{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-4);margin:var(--space-4) 0 var(--space-6);min-width:0}",
  ".due-summary>*{min-width:0}",
  // The Filter panel holds a labelled GET form; its controls take the shared
  // surface, text, control-border and focus tokens so both themes stay usable.
  ".due-filter{margin:var(--space-0);min-width:0;display:flex;flex-direction:column;gap:var(--space-1)}",
  ".due-filter>h2{margin:var(--space-0) 0 var(--space-1)}",
  ".due-filter>label{margin-top:var(--space-2);font-weight:var(--weight-semibold);color:var(--muted);font-size:var(--size-sm)}",
  ".due-filter>select{display:block;width:100%;min-height:44px;padding:var(--space-2) var(--space-3);font:inherit;font-size:var(--size-base);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text)}",
  ".due-filter>button{width:fit-content;margin-top:var(--space-3)}",
  // The featured calendar panel: the theme's featured surface with its own ink,
  // the heading and its calendar glyph, the written rolling range, eight equal
  // day tiles and the footer tallies.
  ".due-calendar{display:flex;flex-direction:column;justify-content:space-between;gap:var(--space-2);padding:var(--space-4) var(--space-6);background:var(--featured);border:1px solid var(--featured-line);border-radius:var(--radius-panel);color:var(--on-nav);min-width:0}",
  ".due-calendar .overview-title{display:flex;align-items:center;gap:var(--space-2);min-width:0}",
  ".due-calendar .overview-title .glyph{display:inline-flex;align-items:center;flex:0 0 auto}",
  ".due-calendar .overview-title .glyph .ico{width:22px;height:22px;color:var(--on-nav)}",
  ".due-calendar h2{margin:var(--space-0);font-size:var(--size-md);color:var(--on-nav);min-width:0;overflow-wrap:anywhere}",
  ".calendar-range{margin:var(--space-0);font-size:var(--size-base);color:var(--on-nav);min-width:0;overflow-wrap:anywhere}",
  ".due-calendar .days{list-style:none;display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:var(--space-1);margin:var(--space-2) 0;padding:var(--space-0);text-align:center;min-width:0}",
  ".due-calendar .days>li{padding:var(--space-2) var(--space-0);border-radius:var(--radius-control);color:var(--on-nav);min-width:0}",
  ".due-calendar .days time{display:grid;justify-items:center;font-size:var(--size-sm);color:var(--on-nav);min-width:0}",
  ".due-calendar .days b{font-size:var(--size-md);line-height:var(--line-height-tight);color:var(--on-nav);font-variant-numeric:tabular-nums}",
  ".due-calendar .days .calendar-month{display:block;font-size:var(--size-xs);font-weight:var(--weight-semibold);line-height:1;color:var(--on-nav)}",
  ".due-calendar .days .calendar-day.today{background:var(--surface);color:var(--accent)}",
  ".due-calendar .days .calendar-day.today time,.due-calendar .days .calendar-day.today b{color:var(--accent);font-weight:var(--weight-bold)}",
  // A marker paints only the dates that carry a task; it is decorative and
  // hidden once the tile shows none.
  ".due-calendar .days .calendar-marker,.overview-foot .marker{display:block;width:7px;height:7px;margin:var(--space-1) auto 0;border-radius:var(--radius-pill);background:var(--on-nav)}",
  ".due-calendar .calendar-day.today .calendar-marker{background:var(--accent)}",
  ".due-calendar .days .calendar-day.new-month:not(.today){border-left:1px solid var(--featured-line);border-radius:0 var(--radius-control) var(--radius-control) 0;background:var(--featured-icon)}",
  ".due-calendar .overview-foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:var(--space-1) var(--space-3);border-top:1px solid var(--featured-line);padding-top:var(--space-3);font-size:var(--size-sm);color:var(--on-nav);min-width:0}",
  ".due-calendar .overview-foot>span{display:inline-flex;align-items:center;gap:var(--space-2);min-width:0;overflow-wrap:anywhere}",
  ".due-calendar .overview-foot>span:first-child{font-weight:var(--weight-bold)}",
  ".due-calendar .overview-foot .marker{margin:var(--space-0);flex:0 0 auto}",
  // Both Due groups are full-width panels of divided rows: each opens with a
  // tinted heading band carrying the group name, its count chip, its range
  // caption and the empty sentence when it lists nothing.
  ".due-group{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-0) var(--space-0);min-width:0;margin-bottom:var(--space-4);overflow-wrap:anywhere}",
  ".due-group>.grouphead{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-3);background:var(--surface);border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-width:0}",
  ".due-group>.grouphead>h2{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:var(--size-lg);font-weight:var(--weight-bold);min-width:0;overflow-wrap:anywhere}",
  ".due-group>.grouphead>h2>i{width:7px;height:7px;border-radius:var(--radius-pill);background:var(--accent);flex:0 0 auto}",
  ".due-group>.grouphead>.range{font-size:var(--size-sm);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  // The printed count is a round chip beside the group name, its own tint pair
  // per group, so the tally reads apart from the words it counts.
  ".due-group>.grouphead .count{display:inline-grid;place-items:center;min-width:25px;height:25px;padding:var(--space-0) var(--space-1);border-radius:var(--radius-pill);font-size:var(--size-sm);font-weight:var(--weight-bold);background:var(--info-bg);color:var(--info-text);font-variant-numeric:tabular-nums}",
  "#overdue>.grouphead .count{background:var(--danger-bg);color:var(--danger-text)}",
  ".due-group>p[data-group-empty]{margin:var(--space-4);color:var(--muted);font-weight:var(--weight-semibold);min-width:0;overflow-wrap:anywhere}",
  ".due-list{list-style:none;margin:var(--space-0);padding:var(--space-0)}",
  // One row is two areas: the details at the left (the linked title with its
  // status chip opposite, the labelled ancestry and the owner and priority) and
  // the deadline at the right (the relative wording above the calendar-marked
  // exact day), separated by a rule. On a narrow screen the deadline drops
  // beneath the details.
  ".due-list>li.due-row{display:grid;grid-template-columns:minmax(0,1fr) 12.25rem;gap:var(--space-1) var(--space-4);align-items:center;border-bottom:1px solid var(--divider);padding:var(--space-3) var(--space-4);min-width:0}",
  ".due-list>li.due-row:last-child{border-bottom:var(--space-0) solid var(--divider)}",
  ".due-row>.details{display:flex;flex-direction:column;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".due-row>.details>.rowtop{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-2);min-width:0}",
  ".due-row>.details>.rowtop>.target{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:var(--space-2);row-gap:var(--space-1);min-width:0;flex:1 1 auto;font-weight:var(--weight-semibold)}",
  ".due-row>.details>.rowtop>.target>.field-label{flex-grow:0;flex-shrink:0;min-width:0}",
  ".due-row>.details>.rowtop>.target>.field-value{flex-grow:1;flex-shrink:1;flex-basis:0;min-width:0;overflow-wrap:anywhere}",
  ".due-row>.details>.rowtop>.target a{min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".due-row>.details>.rowtop>.field[data-field-label=Status]{flex-grow:0;flex-shrink:0;align-items:baseline;column-gap:var(--space-2);row-gap:var(--space-1);min-width:0;max-width:100%}",
  ".due-row>.details>.rowtop>.field[data-field-label=Status]>.field-label{flex-grow:0;flex-shrink:0}",
  ".due-row>.details>.rowtop>.field[data-field-label=Status]>.field-value{flex-grow:0;flex-shrink:0;min-width:0}",
  ".due-row>.details>.ancestry{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-0) var(--space-2);font-size:var(--size-xs);color:var(--muted);min-width:0;overflow-wrap:anywhere}",
  ".due-row>.details>.ancestry>.field{min-width:0;flex-wrap:wrap}",
  ".due-row>.details>.ancestry a{color:var(--muted);min-width:0;max-width:100%;overflow-wrap:anywhere}",
  ".due-row>.details>.facts{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-3);font-size:var(--size-xs);color:var(--muted);min-width:0}",
  ".due-row>.details>.facts>.avatar{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:var(--radius-pill);background:var(--info-bg);color:var(--info-text);font-weight:var(--weight-bold);flex:0 0 auto}",
  ".due-row>.details>.facts .field[data-field-label=Priority] .field-value{display:inline-flex;align-items:center;gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".due-row>.details>.facts .field[data-field-label=Priority] .glyph{flex-grow:0;flex-shrink:0;display:inline-flex;align-items:center}",
  ".due-row>.deadline{display:grid;gap:var(--space-1);border-left:1px solid var(--divider);padding:var(--space-1) var(--space-0) var(--space-1) var(--space-4);min-width:0;overflow-wrap:anywhere}",
  ".due-row>.deadline>.deadline-word{color:var(--info-text);font-weight:var(--weight-bold)}",
  "#overdue .due-row>.deadline>.deadline-word{color:var(--danger-text)}",
  ".due-row>.deadline>.field[data-field-label=Due]{font-size:var(--size-xs);color:var(--muted);min-width:0}",
  ".due-row>.deadline>.field[data-field-label=Due] .field-value{display:inline-flex;align-items:center;column-gap:var(--space-1);min-width:0;overflow-wrap:anywhere}",
  ".due-row>.deadline>.field[data-field-label=Due] .glyph{flex-grow:0;flex-shrink:0;display:inline-flex;align-items:center}",
  // At a desktop width the calendar takes the right of the summary, the Filter
  // panel the left; below it the calendar leads, the filter follows.
  "@media (min-width:901px){.due-summary{grid-template-columns:minmax(0,min(48%,32rem)) minmax(0,1fr);gap:var(--space-6);align-items:start}.due-filter{grid-column:1;grid-row:1}.due-calendar{grid-column:2;grid-row:1}}",
  "@media (max-width:1210px){.due-summary{grid-template-columns:minmax(0,42%) minmax(0,1fr);gap:var(--space-4)}.due-calendar{padding-inline:var(--space-4)}.due-calendar .days{gap:var(--space-1)}.due-calendar .days time{font-size:var(--size-xs)}}",
  "@media (max-width:1030px){.due-summary{grid-template-columns:minmax(0,1fr)}.due-calendar{grid-row:1;gap:var(--space-1);padding:var(--space-4)}.due-calendar .days{margin:var(--space-2) 0}.due-list>li.due-row{grid-template-columns:minmax(0,1fr);gap:var(--space-2)}.due-row>.deadline{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;border-left:var(--space-0) solid var(--divider);padding:var(--space-0);font-size:var(--size-sm)}}",
  "@media (max-width:660px){.due-calendar .days b{font-size:var(--size-md);line-height:var(--line-height-tight)}.due-calendar .days>li{padding:var(--space-2) var(--space-0)}.calendar-range{font-size:var(--size-sm)}.due-group>.grouphead{padding:var(--space-3)}.due-list>li.due-row{padding:var(--space-3)}.due-row>.deadline{border-top:1px solid var(--divider);padding-top:var(--space-2)}.due-calendar .overview-foot{padding-top:var(--space-2)}}",
  "@media (max-width:380px){.due-calendar{padding-inline:var(--space-2)}.due-calendar .days{grid-template-columns:1.25fr repeat(7,minmax(0,1fr))}.due-calendar .days time{font-size:var(--size-xs)}}",
  // The phone row keeps the approved narrow arrangement: a full readable title
  // above a separately visible status, the labelled ancestry below, then the
  // owner tile and priority, with the paired deadline beneath them.
  "@media (max-width:560px){.due-list .rowtop{flex-direction:column;flex-wrap:nowrap;align-items:flex-start;gap:var(--space-2)}.due-row>.details>.rowtop>.target,.due-row>.details>.rowtop>.field[data-field-label=Status]{flex-direction:column;flex-wrap:nowrap;align-items:flex-start;row-gap:var(--space-1)}.due-row>.details>.rowtop>.target>.field-value{flex-grow:1;flex-shrink:1;flex-basis:auto}.due-row>.details>.ancestry{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-1);font-size:var(--size-sm)}.due-row>.details>.ancestry>.field{display:grid;grid-template-columns:5.875rem minmax(0,1fr);gap:var(--space-1);align-items:baseline}.due-row>.details>.ancestry>.field-label{grid-column:1}.due-row>.details>.ancestry>.field>.field-label{grid-column:1}.due-row>.details>.ancestry>.field>.field-value{grid-column:2;min-width:0}.due-row>.details>.ancestry>span[aria-hidden]{display:none}.due-row>.details>.facts{font-size:var(--size-sm);gap:var(--space-2)}.due-row>.details>.facts .field[data-field-label=Priority]{margin-left:auto}.due-row>.deadline>.field[data-field-label=Due]{width:100%;margin-left:var(--space-0)}}",
  // A linked record name is the title a person reads first: it takes the body
  // ink at rest and after a visit (following the Home resting-state
  // precedent) and the semibold weight of every other title, while the shared
  // hover rule still paints the accent. The selector names only the record
  // names each page draws, so the compact accent actions beside them keep
  // their own treatment and the weight stays stable on hover.
  ".due-list .target a:not(:hover),.client-directory li a:not(:hover),:where(.engagement-detail,.project-detail) :is(.target,[data-project-row]) a:not(:hover){color:var(--text);font-weight:var(--weight-semibold)}",
  ".group-heading h2{margin-bottom:var(--space-1)}",

].join("");

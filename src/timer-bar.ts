/**
 * The shared live timer bar: the typed timer context one response builds from
 * the authoritative snapshot and a single reference instant, the escaped bar
 * markup with its own native pause, resume and stop POST forms, the paused
 * disclosure, the accessible idle dialog and the one fixed browser script that
 * keeps the displayed clock and the idle prompt honest from timestamps alone.
 *
 * The module renders markup and a static script only. It reads no store, takes
 * no clock of its own and writes nothing: the caller supplies the snapshot and
 * the reference instant, every stored value is escaped exactly once, and the
 * session identity travels in the existing canonical `startedAt` control the
 * guarded timer routes already validate. A snapshot whose `runningTimer` is
 * absent or null has no timer context, so the ordinary shell renders unchanged.
 */
import { escapeHtml, dataAttr } from "./html.ts";
import type { Snapshot } from "./store.ts";
import { TIMER_KINDS, projectRunningTimer, type TimerKind } from "./timer.ts";
import { TIME_ACTION_TARGETS } from "./time-forms.ts";

/** The human wording of each stopwatch kind, exhaustive over the closed set. */
const TIMER_KIND_LABELS: Readonly<Record<TimerKind, string>> = Object.freeze({
  meeting: "Meeting",
  build: "Build",
  prep: "Prep",
  research: "Research",
  admin: "Admin",
});

/** The idle interval a hand-built snapshot with omitted settings keeps. */
const DEFAULT_IDLE_PROMPT_MINUTES = 90;

/**
 * The trusted timer context of one response: plain escaped-render inputs only.
 * It carries no ready markup, route or stored record reference.
 */
export interface TimerContext {
  /** The stored client name, or the raw id when the snapshot cannot resolve it. */
  readonly clientName: string;
  /** The stored kind token. */
  readonly kind: TimerKind;
  /** The human wording of that kind. */
  readonly kindLabel: string;
  /** The canonical UTC instant the session started: the session identity. */
  readonly startedAt: string;
  /** True while the session holds an open pause interval. */
  readonly paused: boolean;
  /** The active milliseconds accumulated at the reference instant. */
  readonly elapsedMs: number;
  /** The canonical UTC reference instant the script measures its clock from. */
  readonly reference: string;
  /** The server's own time zone name. */
  readonly serverTimeZone: string;
  /** The server's UTC offset in whole minutes at the reference instant. */
  readonly serverOffsetMinutes: number;
  /** The configured whole idle-prompt minutes. */
  readonly idlePromptMinutes: number;
}

/** The zero-padded two-digit spelling of one whole number. */
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Format whole elapsed milliseconds as zero-padded `HH:MM:SS`. Hours are the
 * whole elapsed hours and are never wrapped at 24, so a long session reads its
 * complete duration.
 */
export function formatElapsed(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${String(hours).padStart(2, "0")}:${pad2(minutes)}:${pad2(seconds)}`;
}

/** The human wording of one timer kind. */
export function timerKindLabel(kind: TimerKind): string {
  return TIMER_KIND_LABELS[kind];
}

/**
 * Build the timer context for one response from a snapshot and a reference
 * instant. An absent or null running timer yields `undefined`, so the ordinary
 * shell renders exactly as before. Elapsed time and the paused state come from
 * the shared timestamp projection over the complete pause history, the client
 * name is resolved from `snapshot.clients`, and settings a hand-built snapshot
 * omits fall back to the store's 90-minute default idle interval.
 */
export function timerContextFor(snapshot: Snapshot, now: Date): TimerContext | undefined {
  const timer = snapshot.runningTimer;
  if (timer === undefined || timer === null) return undefined;
  const view = projectRunningTimer(timer, now);
  const client = snapshot.clients.find((candidate) => candidate.id === view.clientId);
  const offset = now.getTimezoneOffset();
  return {
    clientName: client === undefined ? view.clientId : client.name,
    kind: view.kind,
    kindLabel: timerKindLabel(view.kind),
    startedAt: view.startedAt,
    paused: view.paused,
    elapsedMs: view.elapsedMs,
    reference: now.toISOString(),
    serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    serverOffsetMinutes: offset === 0 ? 0 : -offset,
    idlePromptMinutes: snapshot.settings?.idle_prompt_minutes ?? DEFAULT_IDLE_PROMPT_MINUTES,
  };
}

/** The closed set of timer kinds, kept complete by this explicit export. */
export const KNOWN_TIMER_KINDS: readonly TimerKind[] = TIMER_KINDS;

/** The two trusted timer control glyphs, drawn as trusted markup in the bar. */
const PAUSE_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="5" y="3" width="5" height="18" rx="1.5"></rect><rect x="14" y="3" width="5" height="18" rx="1.5"></rect></svg>';
const STOP_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4" y="4" width="16" height="16" rx="2"></rect></svg>';

/** The hidden canonical session identity control every timer form carries. */
function sessionField(startedAt: string): string {
  return `<input type="hidden" name="startedAt" value="${escapeHtml(startedAt)}">`;
}

/** One native POST form with its escaped action target and one named control. */
function actionForm(
  action: string,
  target: string,
  controlClass: string,
  accessibleName: string,
  label: string,
  glyph: string,
  startedAt: string,
  extraFields = "",
): string {
  return (
    `<form method="post" action="${escapeHtml(target)}"${dataAttr("data-timer-action", action)}>` +
    sessionField(startedAt) +
    extraFields +
    `<button type="submit" class="${escapeHtml(controlClass)}" aria-label="${escapeHtml(accessibleName)}">` +
    `${glyph}<span>${escapeHtml(label)}</span></button></form>`
  );
}

/**
 * One timer bar: the live pulse, separated client and kind, the tabular clock,
 * the Pause and Stop native POST controls while active, the paused disclosure
 * whose summary is just Paused while the shared frozen clock stays outside it,
 * Resume and Stop and review while paused, and the
 * accessible idle dialog the fixed script opens when the session has been idle
 * past its threshold. Every stored value is escaped once with the shared HTML
 * helpers, including every quoted data attribute.
 */
export function renderTimerBar(context: TimerContext): string {
  const state = context.paused ? "paused" : "active";
  const elapsed = formatElapsed(context.elapsedMs);
  // One clamp for every derived value: the visible clock, the machine duration
  // and the accessible label all read the same nonnegative whole seconds, so a
  // negative or fractional elapsed value cannot disagree with itself.
  const totalSeconds = Math.max(0, Math.floor(context.elapsedMs / 1000));
  const duration = `PT${Math.floor(totalSeconds / 3600)}H${Math.floor((totalSeconds % 3600) / 60)}M${totalSeconds % 60}S`;
  const summary = `${Math.floor(totalSeconds / 60)} minutes, ${totalSeconds % 60} seconds`;
  const pause = TIME_ACTION_TARGETS["timer-pause"];
  const resume = TIME_ACTION_TARGETS["timer-resume"];
  const stop = TIME_ACTION_TARGETS["timer-stop"];
  const attributes = [
    dataAttr("data-timer", "1"),
    dataAttr("data-state", state),
    dataAttr("data-started-at", context.startedAt),
    dataAttr("data-reference", context.reference),
    dataAttr("data-elapsed-ms", String(context.elapsedMs)),
    dataAttr("data-idle-minutes", String(context.idlePromptMinutes)),
    dataAttr("data-server-offset", String(context.serverOffsetMinutes)),
    dataAttr("data-server-time-zone", context.serverTimeZone),
  ].join("");
  const controls = context.paused
    ? `<details class="timer-paused" data-timer-paused open><summary>Paused</summary>` +
      `<div class="timer-paused-actions">` +
      actionForm("resume", resume, "resume", "Resume timer", "Resume", "", context.startedAt) +
      actionForm(
        "stop",
        stop,
        "stop",
        "Stop and review timer",
        "Stop and review",
        STOP_GLYPH,
        context.startedAt,
      ) +
      `</div></details>`
    : `<div class="timer-controls">` +
      actionForm("pause", pause, "pause", "Pause timer", "Pause", PAUSE_GLYPH, context.startedAt) +
      actionForm(
        "stop",
        stop,
        "stop",
        "Stop timer and review draft",
        "Stop",
        STOP_GLYPH,
        context.startedAt,
      ) +
      `</div>`;
  const dialog =
    `<dialog class="timer-idle" data-timer-idle aria-labelledby="timer-idle-title">` +
    `<h2 id="timer-idle-title">Still on this?</h2>` +
    `<p data-timer-idle-who>${escapeHtml(context.clientName)} · ${escapeHtml(context.kindLabel)}</p>` +
    `<p data-timer-idle-message>You’ve been idle for <span data-timer-idle-minutes>0</span> minutes. When should the timer stop?</p>` +
    `<div class="timer-idle-actions">` +
    `<button type="button" class="primary" data-timer-keep-going>Keep going</button>` +
    actionForm("stop-now", stop, "secondary", "Stop now", "Stop now", "", context.startedAt) +
    actionForm(
      "stop-idle",
      stop,
      "secondary",
      "Stop at the time I went idle",
      "Stop at the time I went idle",
      "",
      context.startedAt,
      `<input type="hidden" name="endDate" value=""><input type="hidden" name="endTime" value="">`,
    ) +
    `</div></dialog>`;
  return (
    `<section class="timer"${attributes} aria-label="Running timer">` +
    `<div class="live"><span class="pulse" aria-hidden="true"></span>` +
    `<strong>${escapeHtml(context.clientName)}</strong><span>${escapeHtml(context.kindLabel)}</span></div>` +
    `<time data-timer-clock datetime="${escapeHtml(duration)}" aria-label="${escapeHtml(summary)}">${escapeHtml(elapsed)}</time>` +
    controls +
    dialog +
    `</section>`
  );
}

/**
 * The one fixed browser script the timer bar runs. Every session-specific
 * input is read from the bar's escaped attributes; the displayed clock is
 * recalculated from the initial active milliseconds and the clock difference
 * from the reference instant on each callback, paused displays stay frozen and
 * every paint writes the visible clock, its machine duration and its accessible
 * label from that one clamped whole-second value so they can never disagree;
 * run no idle check, and trusted in-app interaction is shared through one
 * storage key scoped to `startedAt`, initialized from the latest valid stored
 * interaction or the session start and falling back to memory when storage is
 * unavailable. Ticks perform no storage or network write.
 *
 * Two decisions are recorded here. First, a trusted Resume activation is the
 * latest in-app interaction: while the bar is paused its own submit button
 * records the activation instant once, updates the in-memory baseline and
 * writes the shared `startedAt`-scoped entry before the native form navigation
 * leaves the page, so the resumed document reads that instant as its idle
 * baseline. Pointer and keyboard activation both arrive as the button's trusted
 * click, while synthetic activations and unrelated activity while paused
 * advance nothing. That shared entry also reconciles another tab: a storage event
 * for this session whose value is a finite numeric instant newer than the local
 * baseline advances the baseline, closes an outstanding dialog whenever the
 * session is back inside its idle interval, and refreshes without writing.
 * Third, Chromium's screen lock is read from the detector's own `screenState`,
 * so a transition to `locked` submits the active pause form once per locked
 * period and `unlocked` rearms that guard, while `userState` alone leaves the
 * timer running. Fourth, the idle-stop date and minute describe that captured
 * interaction in the server's own named time zone through the offset
 * `Intl.DateTimeFormat` applies at that instant, never the offset that applied
 * when the page was rendered and never the browser's local zone; the render-time
 * offset remains only the fallback when named-zone formatting is unavailable.
 */
const TIMER_BAR_SCRIPT_LINES = [
  "(function(){",
  "'use strict';",
  "var section=document.querySelector('[data-timer]');",
  "if(section===null){return;}",
  "var paused=section.getAttribute('data-state')==='paused';",
  "var startedAt=section.getAttribute('data-started-at')||'';",
  "var startedMs=Date.parse(startedAt);",
  "if(!isFinite(startedMs)){startedMs=0;}",
  "var referenceMs=Date.parse(section.getAttribute('data-reference')||'');",
  "if(!isFinite(referenceMs)){referenceMs=Date.now();}",
  "var initialElapsed=Number(section.getAttribute('data-elapsed-ms'));",
  "if(!isFinite(initialElapsed)||initialElapsed<0){initialElapsed=0;}",
  "var idleMinutes=Number(section.getAttribute('data-idle-minutes'));",
  "if(!isFinite(idleMinutes)||idleMinutes<1){idleMinutes=90;}",
  "var idleMs=idleMinutes*60000;",
  "var offsetMinutes=Number(section.getAttribute('data-server-offset'));",
  "if(!isFinite(offsetMinutes)){offsetMinutes=0;}",
  "var serverTimeZone=section.getAttribute('data-server-time-zone')||undefined;",
  "var clock=section.querySelector('[data-timer-clock]');",
  "var replacements=document.querySelectorAll('[data-replacement-text]');",
  "var dialog=section.querySelector('[data-timer-idle]');",
  "var keepGoing=dialog===null?null:dialog.querySelector('[data-timer-keep-going]');",
  "var idleMinutesText=dialog===null?null:dialog.querySelector('[data-timer-idle-minutes]');",
  "var idleStopForm=dialog===null?null:dialog.querySelector('form[data-timer-action=\"stop-idle\"]');",
  "var pauseForm=section.querySelector('form[data-timer-action=\"pause\"]');",
  "var resumeForm=section.querySelector('form[data-timer-action=\"resume\"]');",
  "var resumeButton=resumeForm===null?null:resumeForm.querySelector('button[type=\"submit\"]');",
  "var storageKey='devmesh.timer.idle.'+startedAt;",
  "var baseline=startedMs;",
  "var captured=startedMs;",
  "var lockAttempted=false;",
  "function pad(value){return (value<10?'0':'')+value;}",
  "function wholeSeconds(ms){return Math.floor(Math.max(0,ms)/1000);}",
  "function format(total){",
  "  var hours=Math.floor(total/3600);",
  "  var minutes=Math.floor((total%3600)/60);",
  "  var seconds=total%60;",
  "  return pad(hours)+':'+pad(minutes)+':'+pad(seconds);",
  "}",
  "function formatSummary(total){return Math.floor(total/60)+' minutes, '+(total%60)+' seconds';}",
  "function elapsedMs(){",
  "  if(paused){return initialElapsed;}",
  "  return initialElapsed+(Date.now()-referenceMs);",
  "}",
  "function isOverdue(now){return !paused&&now-baseline>=idleMs;}",
  "function readStored(){",
  "  var raw=null;",
  "  try{raw=window.localStorage.getItem(storageKey);}catch(error){raw=null;}",
  "  if(raw===null){return;}",
  "  try{",
  "    var parsed=JSON.parse(raw);",
  "    var at=parsed!==null&&typeof parsed==='object'?Number(parsed.at):NaN;",
  "    if(isFinite(at)&&at>baseline){baseline=at;}",
  "  }catch(error){}",
  "}",
  "function persist(at){",
  "  try{window.localStorage.setItem(storageKey,JSON.stringify({at:at}));}catch(error){}",
  "}",
  "function serverLocal(ms){",
  "  var values={};",
  "  try{",
  "    var parts=new Intl.DateTimeFormat('en-US',{timeZone:serverTimeZone,hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).formatToParts(new Date(ms));",
  "    for(var i=0;i<parts.length;i++){if(parts[i].type!=='literal'){values[parts[i].type]=parts[i].value;}}",
  "  }catch(error){",
  "    var shifted=new Date(ms+offsetMinutes*60000);",
  "    values.year=String(shifted.getUTCFullYear());",
  "    values.month=pad(shifted.getUTCMonth()+1);",
  "    values.day=pad(shifted.getUTCDate());",
  "    values.hour=pad(shifted.getUTCHours());",
  "    values.minute=pad(shifted.getUTCMinutes());",
  "  }",
  "  var hour=values.hour==='24'?'00':values.hour;",
  "  return {",
  "    date:values.year+'-'+values.month+'-'+values.day,",
  "    time:pad(Number(hour))+':'+pad(Number(values.minute))",
  "  };",
  "}",
  "function capturedEnd(){",
  "  var minute=Math.floor(captured/60000)*60000;",
  "  if(minute<startedMs){minute=Math.ceil(startedMs/60000)*60000;}",
  "  return minute;",
  "}",
  "function fillIdleStop(){",
  "  if(idleStopForm===null){return;}",
  "  var local=serverLocal(capturedEnd());",
  "  var dateField=idleStopForm.querySelector('input[name=\"endDate\"]');",
  "  var timeField=idleStopForm.querySelector('input[name=\"endTime\"]');",
  "  if(dateField!==null){dateField.value=local.date;}",
  "  if(timeField!==null){timeField.value=local.time;}",
  "}",
  "function dialogOpen(){return dialog!==null&&dialog.hasAttribute('open');}",
  "function openPrompt(now){",
  "  if(paused||dialog===null||dialogOpen()){return;}",
  "  captured=Math.max(startedMs,Math.min(baseline,now));",
  "  fillIdleStop();",
  "  var whole=Math.floor(Math.max(0,now-baseline)/60000);",
  "  if(idleMinutesText!==null){idleMinutesText.textContent=String(whole);}",
  "  if(typeof dialog.showModal==='function'){",
  "    try{dialog.showModal();}catch(error){dialog.setAttribute('open','');}",
  "  }else{dialog.setAttribute('open','');}",
  "}",
  "function evaluate(){",
  "  if(paused){return;}",
  "  var now=Date.now();",
  "  if(!dialogOpen()&&isOverdue(now)){openPrompt(now);}",
  "}",
  "function paintReplacement(ms){",
  "  var minutes=Math.max(1,Math.floor(ms/60000));",
  "  var unit=minutes===1?'minute':'minutes';",
  "  for(var i=0;i<replacements.length;i++){",
  "    var span=replacements[i];",
  "    if(span.getAttribute('data-replacement-started-at')!==startedAt){continue;}",
  "    var kind=span.getAttribute('data-replacement-kind')||'';",
  "    var ceiling=Number(span.getAttribute('data-replacement-max-minutes'));",
  "    var recovery=span.getAttribute('data-replacement-recovery')||'';",
  "    var next=minutes>ceiling?recovery:'Starting a new timer saves the current '+minutes+' '+unit+' of '+kind+' as a draft.';",
  "    if(span.textContent!==next){span.textContent=next;}",
  "  }",
  "}",
  "function paint(){",
  "  var ms=elapsedMs();",
  "  paintReplacement(ms);",
  "  if(clock===null){return;}",
  "  var total=wholeSeconds(ms);",
  "  clock.textContent=format(total);",
  "  clock.setAttribute('datetime','PT'+Math.floor(total/3600)+'H'+Math.floor((total%3600)/60)+'M'+(total%60)+'S');",
  "  clock.setAttribute('aria-label',formatSummary(total));",
  "}",
  "function refresh(){paint();evaluate();}",
  "function record(){",
  "  if(paused||dialogOpen()){return;}",
  "  var now=Date.now();",
  "  if(isOverdue(now)){openPrompt(now);paint();return;}",
  "  baseline=now;",
  "  persist(now);",
  "  paint();",
  "}",
  "function onActivity(event){",
  "  if(event&&event.isTrusted===false){return;}",
  "  record();",
  "}",
  "function onResumeClick(event){",
  "  if(event&&event.isTrusted===false){return;}",
  "  var now=Date.now();",
  "  baseline=now;",
  "  persist(now);",
  "}",
  "if(paused&&resumeButton!==null){",
  "  resumeButton.addEventListener('click',onResumeClick);",
  "}",
  "function closePrompt(){",
  "  if(dialog!==null&&dialogOpen()){",
  "    if(typeof dialog.close==='function'){dialog.close();}else{dialog.removeAttribute('open');}",
  "  }",
  "}",
  "if(keepGoing!==null){",
  "  keepGoing.addEventListener('click',function(){",
  "    closePrompt();",
  "    var now=Date.now();",
  "    baseline=now;",
  "    persist(now);",
  "    refresh();",
  "  });",
  "}",
  "window.addEventListener('pointerdown',onActivity,{passive:true});",
  "window.addEventListener('keydown',onActivity,{passive:true});",
  "window.addEventListener('touchstart',onActivity,{passive:true});",
  "window.addEventListener('scroll',onActivity,{passive:true,capture:true});",
  "window.addEventListener('storage',function(event){",
  "  if(event.key!==storageKey||typeof event.newValue!=='string'){return;}",
  "  try{",
  "    var parsed=JSON.parse(event.newValue);",
  "    var at=parsed!==null&&typeof parsed==='object'?parsed.at:NaN;",
  "    if(typeof at==='number'&&isFinite(at)&&at>baseline){",
  "      baseline=at;",
  "      if(dialogOpen()&&!isOverdue(Date.now())){closePrompt();}",
  "      refresh();",
  "    }",
  "  }catch(error){}",
  "});",
  "window.addEventListener('pageshow',refresh);",
  "window.addEventListener('focus',refresh);",
  "document.addEventListener('visibilitychange',refresh);",
  "if(!paused&&typeof window.IdleDetector==='function'&&navigator.permissions&&typeof navigator.permissions.query==='function'){",
  "  try{",
  "    navigator.permissions.query({name:'idle-detection'}).then(function(status){",
  "      if(!status||status.state!=='granted'){return;}",
  "      var detector=new window.IdleDetector();",
  "      detector.addEventListener('change',function(){",
  "        var screenState=detector.screenState;",
  "        if(screenState==='locked'){",
  "          if(!lockAttempted){",
  "            lockAttempted=true;",
  "            if(pauseForm!==null&&typeof pauseForm.submit==='function'){pauseForm.submit();}",
  "          }",
  "        }else if(screenState==='unlocked'){",
  "          lockAttempted=false;",
  "        }",
  "      });",
  "      var starting=detector.start({threshold:idleMs});",
  "      if(starting&&typeof starting.catch==='function'){starting.catch(function(){});}",
  "    }).catch(function(){});",
  "  }catch(error){}",
  "}",
  "readStored();",
  "refresh();",
  "setInterval(function(){paint();evaluate();},1000);",
  "})();",
];

/** The exact inline script bytes the timer bar runs; the CSP hash is taken over these exact bytes. */
export const TIMER_BAR_SCRIPT: string = TIMER_BAR_SCRIPT_LINES.join("\n");

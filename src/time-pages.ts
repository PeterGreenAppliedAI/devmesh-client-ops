/**
 * The Time composition layer: the one place where the prepared Time ledger,
 * invoice panels and guarded time handlers are joined into page documents with
 * the shared application shell.
 *
 * Parsing, validation, calculations, session identity checks, reviewed-selection
 * verification and every write stay in the supplied adapters (`src/time-routes.ts`)
 * and the owned store. This module only turns one snapshot and one reference
 * instant into a page, and adapts the server-built redirects a successful time
 * write returns so every destination names a registered GET page.
 */
import { redirect, renderPage, type Page, type Redirect } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import {
  invoicePanelInput,
  renderInvoicePeriodForm,
  renderInvoicePreviewFromContext,
  renderLockedInvoiceResult,
} from "./invoice-panels.ts";
import { renderTimeLedger } from "./time-ledger.ts";
import {
  timeRoutes,
  type InvoicePreviewContext,
  type StoppedDraftChoice,
  type TimeMatch,
  type TimePageContext,
  type TimeRouteOptions,
  type TimeRouteTable,
} from "./time-routes.ts";
import type { Snapshot, Store } from "./store.ts";
import { dataAttr, richLink } from "./html.ts";
import { icon } from "./ui-icons.ts";

/** The stable instance prefix of the Time ledger page. */
const LEDGER_PREFIX = "time";

/** The stable instance prefix of the invoice memo page. */
const MEMO_PREFIX = "inv";

/** The one committed entry id a redirect path names, or null. */
function entryIdOf(location: string): string | null {
  const match = /^\/time\/(time-[1-9][0-9]*)$/.exec(location);
  return match === null ? null : match[1];
}

/** One Time page: the ledger body, its heading actions and the shared shell. */
export function renderTimePage(context: TimePageContext): Page {
  const ledger = renderTimeLedger({
    snapshot: context.snapshot,
    now: context.now,
    prefix: LEDGER_PREFIX,
  });
  return renderPage("Time", ledger.body, {
    ...layoutContextFor("/time", context.snapshot),
    renderHeading: ledger.renderHeading,
    editor: ledger.editor,
  });
}

/** The Invoice memo heading: the shell's one h1 beside a Back to Time link. */
function memoHeading(h1Html: string): string {
  return (
    `<header class="inv-titlebar"${dataAttr("data-memo-heading", MEMO_PREFIX)}>` +
    `${h1Html}<div class="inv-memo-actions"${dataAttr("data-memo-actions", MEMO_PREFIX)}>` +
    richLink("/time", "ui-link", `${icon("arrow")}<span>Back to Time</span>`, dataAttr("data-back-to-time", MEMO_PREFIX)) +
    `</div></header>`
  );
}

/** The distinct nonempty invoice numbers the snapshot carries, in order. */
function lockedInvoiceNumbers(snapshot: Snapshot): readonly string[] {
  const seen = new Set<string>();
  const numbers: string[] = [];
  for (const entry of snapshot.timeEntries ?? []) {
    if (entry.invoiceNumber === "" || seen.has(entry.invoiceNumber)) continue;
    seen.add(entry.invoiceNumber);
    numbers.push(entry.invoiceNumber);
  }
  return numbers;
}

/** The Read-only Invoice memo page: period form and the locked invoice groups. */
export function renderInvoiceMemoPage(context: TimePageContext): Page {
  const input = invoicePanelInput(context, MEMO_PREFIX);
  const locked = lockedInvoiceNumbers(context.snapshot)
    .map((number) => renderLockedInvoiceResult({ ...input, prefix: `${MEMO_PREFIX}-${number}` }, number))
    .join("");
  return renderPage("Invoice memo", renderInvoicePeriodForm(input) + locked, {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
  });
}

/** One reviewed preview page composed directly from the supplied preview context. */
export function renderInvoicePreviewPage(context: InvoicePreviewContext): Page {
  return renderPage("Invoice memo", renderInvoicePreviewFromContext(context, MEMO_PREFIX), {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
    editor: true,
  });
}

/** The server-controlled stopped-draft destination choice: the ordinary Time page. */
export function stoppedDraftDestination(_entry: unknown, _over12Hours: boolean): StoppedDraftChoice {
  return "time";
}

/** The renderer options this composition supplies to the prepared time table. */
export function timePageOptions(now?: () => Date): TimeRouteOptions {
  return {
    ...(now === undefined ? {} : { now }),
    time: renderTimePage,
    invoiceMemo: renderInvoiceMemoPage,
    presentPreview: renderInvoicePreviewPage,
    stoppedDraft: stoppedDraftDestination,
  };
}

/**
 * Build the Time route table and adapt its server-built redirects: an edit or
 * end correction returns to Time at the committed entry's anchor rather than to
 * the deferred entry GET, and clearing one entry's invoice number returns to
 * the invoice memo. Destinations come from the committed id the store returned
 * and the matched server path alone.
 */
export function composeTimeRoutes(store: Store, now?: () => Date): TimeRouteTable {
  const table = timeRoutes(store, timePageOptions(now));
  const adapted = (location: string, requestPath: string): Redirect => {
    if (requestPath.endsWith("/clear-invoice")) return redirect("/time/invoice-memo");
    const id = entryIdOf(location);
    return id === null ? redirect(location) : redirect(`/time#${id}`);
  };
  return {
    match: (path: string): TimeMatch | null => table.match(path),
    route: (matched: TimeMatch, method: "GET" | "POST") => {
      const route = table.route(matched, method);
      if (route === undefined) return undefined;
      return {
        ...route,
        render(request) {
          return Promise.resolve(route.render(request)).then((result) =>
            "location" in result && "headers" in result ? adapted(result.location, request.path) : result,
          );
        },
      };
    },
  };
}

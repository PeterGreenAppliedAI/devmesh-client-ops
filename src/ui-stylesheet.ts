/**
 * The content-hashed URL of the one shared stylesheet.
 *
 * `src/ui-style.ts` stays the single source of truth for the CSS: this module
 * only names the address the same string is served at. The digest is computed
 * once here, at module initialization, over the exact UTF-8 bytes of
 * `UI_STYLE`, so the URL changes exactly when the sheet's bytes change and a
 * browser may keep a fetched copy under that name forever.
 *
 * No CSS is kept here and no response bytes are exported: the server reads
 * `UI_STYLE` itself and prepares the bytes it sends privately, so a caller
 * cannot hand the shell different bytes under this path.
 */
import { createHash } from "node:crypto";
import { UI_STYLE } from "./ui-style.ts";

/**
 * The lowercase 64-character hexadecimal SHA-256 digest of the exact UTF-8
 * bytes of `UI_STYLE`.
 */
const DIGEST = createHash("sha256").update(Buffer.from(UI_STYLE, "utf8")).digest("hex");

/**
 * The one URL the shared stylesheet is served at: `/assets/ui-<digest>.css`.
 * The server registers this exact literal path as a built-in, GET-only
 * destination; the document shells keep their inline copy of the same CSS.
 */
export const UI_STYLESHEET_PATH = `/assets/ui-${DIGEST}.css`;

/**
 * Literal search over workspace text: one compiled matcher per query, ranked
 * matches, and a plain-text passage excerpt around the first occurrence.
 *
 * The query is prepared once. Every candidate is normalized on its own with the
 * same whitespace semantics as `canonicalize` from `./transcript.ts`, so a
 * compiled matcher keeps no match position and may be called repeatedly on any
 * sequence of values. Matching is a Unicode case-insensitive literal match:
 * punctuation and diacritics stay significant and no regex, wildcard or query
 * syntax is interpreted. Case folding can change the length of the matched text
 * (`K` for `k`), so ranks come from the offsets of the first match in the
 * normalized candidate, and the excerpt is cut from those same offsets so the
 * original case of the passage is preserved.
 */
import { canonicalize } from "./transcript.ts";

/** The context kept on each side of the first match, in Unicode code points. */
const EXCERPT_CONTEXT = 32;

/** How a candidate relates to the query: whole value, at its start, or inside it. */
type SearchRank = 0 | 1 | 2;

/** One matcher result: the rank, plus an excerpt when one was requested. */
type SearchMatch = { rank: SearchRank; excerpt?: string };

/** A compiled matcher: reusable over any candidate, and safe to call repeatedly. */
type SearchMatcher = (value: string, withExcerpt?: boolean) => SearchMatch | null;

/** The single ellipsis marking context omitted on one side of an excerpt. */
const ELLIPSIS = "…";

/** Escape every RegExp metacharacter so the normalized query matches literally. */
function escapeLiteral(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/**
 * The start of the excerpt: `start` moved back by at most `EXCERPT_CONTEXT`
 * code points. The code point at `index - 2` decides the step, so a surrogate
 * pair is consumed whole and never split.
 */
function contextStart(text: string, start: number): number {
  let index = start;
  let count = 0;
  while (count < EXCERPT_CONTEXT && index > 0) {
    index -= (text.codePointAt(index - 2) ?? 0) > 0xffff ? 2 : 1;
    count += 1;
  }
  return index;
}

/**
 * The end of the excerpt: `end` moved forward by at most `EXCERPT_CONTEXT`
 * code points. The code point at `index` decides the step, so a surrogate pair
 * is consumed whole and never split.
 */
function contextEnd(text: string, end: number): number {
  let index = end;
  let count = 0;
  while (count < EXCERPT_CONTEXT && index < text.length) {
    index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
    count += 1;
  }
  return index;
}

/** The rank of the first match, from its offsets in the normalized candidate. */
function rankOf(normalized: string, start: number, end: number): SearchRank {
  if (start > 0) return 2;
  return end === normalized.length ? 0 : 1;
}

/**
 * Compile a literal search query. A blank normalized query has nothing to look
 * for, so it returns `null`; every other query returns a matcher that finds its
 * first case-insensitive literal occurrence in a candidate and ranks it.
 */
export function compileSearch(query: string): SearchMatcher | null {
  const normalizedQuery = canonicalize(query);
  if (normalizedQuery.length === 0) return null;
  const pattern = new RegExp(escapeLiteral(normalizedQuery), "iu");
  return (value: string, withExcerpt = false): SearchMatch | null => {
    const normalized = canonicalize(value);
    const match = pattern.exec(normalized);
    if (match === null) return null;
    const start = match.index;
    const end = start + match[0].length;
    const rank = rankOf(normalized, start, end);
    if (!withExcerpt) return { rank };
    const from = contextStart(normalized, start);
    const to = contextEnd(normalized, end);
    const excerpt = (from > 0 ? ELLIPSIS : "") + normalized.slice(from, to) + (to < normalized.length ? ELLIPSIS : "");
    return { rank, excerpt };
  };
}

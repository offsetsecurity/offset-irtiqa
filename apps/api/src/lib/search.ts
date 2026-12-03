import { z } from "zod";

/**
 * The search box's text, as a list query value. Long enough for any field a
 * person would type into a search box, short enough to stay cheap.
 */
export const searchText = z.string().trim().max(200).optional();

/**
 * A `like` pattern that finds `text` anywhere, with `%`, `_` and `\` matched
 * as themselves: what somebody types is data, never a wildcard. Use it with
 * `like $n escape '\'`.
 */
export function containsPattern(text: string): string {
  return `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * One `where` clause that matches `text` in any of `columns` (fixed in code,
 * never from the request), with its bound value pushed onto `params`.
 */
export function searchWhere(columns: readonly string[], text: string, params: unknown[]): string {
  params.push(containsPattern(text));
  const n = params.length;
  return `(${columns.map((c) => `lower(coalesce(${c}, '')) like $${n} escape '\\'`).join(" or ")})`;
}

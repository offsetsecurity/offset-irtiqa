import { z } from "zod";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./errors.js";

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

/**
 * Searches each person may make in a minute, across every list and every
 * session they have open. A search reads every row of a list, and the
 * database answers one request at a time: 25 sessions searching non-stop made
 * another person's list wait 31 s (0.3.1 release security check, A2-M2).
 * Typing in a search box sends one search after 300 ms without typing, so a
 * person working normally stays far below this.
 */
export const SEARCHES_PER_MINUTE = 60;
const WINDOW_MS = 60_000;
/** A clock that only goes forward: a change of the server's time cannot reset or stretch the minute. */
const now = (): number => performance.now();
const recent = new Map<string, number[]>();

/**
 * Counts one search for the signed-in person, or refuses it with 429 and a
 * Retry-After once they are over the limit. Call it only when a search (`q`)
 * was sent; a page or a filter without one is not counted.
 */
export function limitSearch(request: FastifyRequest, reply: FastifyReply): void {
  const who = request.user?.id;
  if (!who) return; // the route's own guard has already refused anyone signed out
  const at = now();
  const times = (recent.get(who) ?? []).filter((t) => at - t < WINDOW_MS);
  if (times.length >= SEARCHES_PER_MINUTE) {
    recent.set(who, times);
    reply.header("retry-after", String(Math.max(1, Math.ceil((WINDOW_MS - (at - times[0]!)) / 1000))));
    throw new HttpError(429, "Too many searches in a minute. Wait a moment and try again.");
  }
  times.push(at);
  recent.set(who, times);
  // Forget people who have not searched for a minute, so the map stays small.
  if (recent.size > 1000) for (const [k, v] of recent) if (!v.some((t) => at - t < WINDOW_MS)) recent.delete(k);
}

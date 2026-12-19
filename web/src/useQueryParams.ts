import { useMemo, useRef } from "react";
import { useLocation, useRouter } from "wouter";

/** Parameters that say where in a list one is, not what it holds: a change of them keeps the page. */
const PLACE = ["page", "task"];

/**
 * The parameters of the address (`?state=running&page=2`), and a function
 * that changes some of them in place; null or "" removes one.
 *
 * - A list starts again from its first page when a filter gets another
 *   value. Setting the values already there changes nothing.
 * - This is the one place that parses the query string. wouter's own
 *   `useSearchParams` decodes it once too often: a search for the literal text
 *   `foo%20bar` comes back as `foo bar`.
 */
export function useQueryParams(): [URLSearchParams, (changes: Record<string, string | null>) => void] {
  const router = useRouter();
  const raw = router.searchHook(router);
  const [location, navigate] = useLocation();
  const params = useMemo(() => new URLSearchParams(raw), [raw]);
  // What the next change starts from: also a change made since the last render.
  const latest = useRef(params);
  latest.current = params;

  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(latest.current);
    let changed = false;
    let filtered = false;
    for (const [key, value] of Object.entries(changes)) {
      if ((value || null) === (next.get(key) || null)) continue;
      if (value) next.set(key, value);
      else next.delete(key);
      changed = true;
      filtered ||= !PLACE.includes(key);
    }
    if (!changed) return;
    if (filtered && !("page" in changes)) next.delete("page");
    latest.current = next;
    const search = next.toString();
    navigate(location + (search ? `?${search}` : ""), { replace: true });
  };
  return [params, set];
}

/** The page of a list the address asks for, from 1; anything that is no page number, or too large for an offset, is the first. */
export function pageOf(params: URLSearchParams, pageSize: number): number {
  const page = Number(params.get("page"));
  return page >= 1 && Number.isSafeInteger(page) && Number.isSafeInteger(page * pageSize) ? page : 1;
}

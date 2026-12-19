/**
 * The HTTP client: the login token and calls to the REST API.
 *
 * The token lives in localStorage and is the single source of truth for
 * "logged in": the app subscribes to it (`useToken`) and shows the login
 * screen whenever it is absent. A 401 answer to a call made with the current
 * token removes it, which therefore logs the user out.
 */
import { useSyncExternalStore } from "react";

const TOKEN_KEY = "slaim-token";
const listeners = new Set<() => void>();

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab logging in or out.
  const onStorage = (e: StorageEvent) => e.key === TOKEN_KEY && listener();
  addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    removeEventListener("storage", onStorage);
  };
}

export const useToken = (): string | null => useSyncExternalStore(subscribe, getToken);

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Sends a request with the stored token and returns the response if it is a success. */
async function send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const token = getToken();
  const res = await fetch(path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (res.ok) return res;
  // Only the token the request was made with is dropped: a slow request from
  // before a new login must not log the new session out.
  if (res.status === 401 && token && token === getToken()) setToken(null);
  const data: unknown = await res.json().catch(() => null);
  const message = data && typeof data === "object" && "error" in data ? String(data.error) : `HTTP ${res.status}`;
  throw new ApiError(res.status, message);
}

/** Calls the API and returns its JSON. Throws an `ApiError` with the server's message on failure. */
export async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await (await send(method, path, body, signal)).json()) as T;
}

/** One page of a list, and how many items the whole list has (the `X-Total-Count` header). */
export interface Paged<T> {
  items: T[];
  total: number;
}

/** Calls a paged list of the API. */
export async function apiPage<T>(path: string, signal?: AbortSignal): Promise<Paged<T>> {
  const res = await send("GET", path, undefined, signal);
  const items = (await res.json()) as T[];
  const total = Number(res.headers.get("x-total-count") ?? items.length);
  return { items, total };
}

export const getText = async (path: string, signal?: AbortSignal): Promise<string> => (await send("GET", path, undefined, signal)).text();

/** A path with a query string; parameters that are undefined, empty or false are left out. */
export function withQuery(path: string, params: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "" && value !== false) query.set(key, String(value));
  }
  const q = query.toString();
  return q ? `${path}?${q}` : path;
}

/** A file path as URL path segments. */
export const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/**
 * Saves a file the API serves. The API wants the token in a header, which a
 * plain link cannot send, so the file is fetched into memory first: fine for
 * logs and results, slow for very large archives.
 */
export async function downloadFile(path: string, filename: string): Promise<void> {
  const blob = await (await send("GET", path)).blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** The first `maxBytes` of a text file; the rest is not transferred. */
export async function previewFile(path: string, maxBytes: number, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  const res = await send("GET", path, undefined, signal);
  const reader = res.body?.getReader();
  if (!reader) return { text: await res.text(), truncated: false };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    const room = maxBytes - bytes;
    if (value.byteLength > room) {
      await reader.cancel();
      return { text: text + decoder.decode(value.subarray(0, room)), truncated: true };
    }
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
}

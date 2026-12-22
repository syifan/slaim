import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { createQueryClient } from "../api/hooks.ts";
import { Providers } from "../Providers.tsx";

/**
 * Renders inside the app's providers, at `path`. Also returns the query
 * client, to refetch at will, `navigate`, to change the address as a link
 * elsewhere on the page would, and `address`, which says what it is now.
 */
export function renderApp(ui: ReactElement, path = "/") {
  const { hook, searchHook, navigate, history } = memoryLocation({ path, record: true });
  const queryClient = createQueryClient();
  const view = render(
    <Providers env="test">
      <QueryClientProvider client={queryClient}>
        <Router hook={hook} searchHook={searchHook}>{ui}</Router>
      </QueryClientProvider>
    </Providers>,
  );
  return { ...view, queryClient, navigate, address: () => history.at(-1) };
}

/** Renders the whole app, which brings its own query client, at `path`. */
export function renderWholeApp(ui: ReactElement, path = "/") {
  const { hook, searchHook } = memoryLocation({ path });
  return render(
    <Providers env="test">
      <Router hook={hook} searchHook={searchHook}>{ui}</Router>
    </Providers>,
  );
}

/**
 * A `fetch` that answers from `routes`, keyed by "METHOD /path?query"; anything else is a 404.
 * A list answer gets its length as `X-Total-Count` unless the route gives a `total`.
 */
export function fakeFetch(routes: Record<string, { status?: number; body: unknown; total?: number }>) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`] ?? { status: 404, body: { error: "not found" } };
    const total = route.total ?? (Array.isArray(route.body) ? route.body.length : undefined);
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json", ...(total === undefined ? {} : { "x-total-count": String(total) }) },
    });
  };
}

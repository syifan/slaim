import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { createQueryClient } from "../api/hooks.ts";
import { Providers } from "../Providers.tsx";

/** Renders inside the app's providers, at `path`. Also returns the query client, to refetch at will. */
export function renderApp(ui: ReactElement, path = "/") {
  const { hook, searchHook } = memoryLocation({ path });
  const queryClient = createQueryClient();
  const view = render(
    <Providers env="test">
      <QueryClientProvider client={queryClient}>
        <Router hook={hook} searchHook={searchHook}>{ui}</Router>
      </QueryClientProvider>
    </Providers>,
  );
  return { ...view, queryClient };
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

/** A `fetch` that answers from `routes`, keyed by "METHOD /path?query"; anything else is a 404. */
export function fakeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`] ?? { status: 404, body: { error: "not found" } };
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
  };
}

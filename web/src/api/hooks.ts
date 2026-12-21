/**
 * Data fetching on TanStack Query. A query's key starts with the API path
 * it reads, so a mutation names what it changed by path prefix:
 * `invalidates: ["/api/jobs"]` refetches the job list, every job and their
 * task lists.
 */
import { notifications } from "@mantine/notifications";
import { keepPreviousData, QueryClient, useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { DANGER } from "../theme.ts";
import { api, ApiError, apiPage, getText, type Paged } from "./client.ts";

/**
 * The login an action was started under (see App.tsx). Once it has `ended`,
 * the action's answer is nobody's business any more: it is not reported,
 * and nothing follows from it.
 */
export const LoginLifetimeContext = createContext<{ ended: boolean }>({ ended: false });

/** How often views refetch, in milliseconds. */
export const POLL = { live: 5_000, slow: 30_000, never: false } as const;

/** How often the head records the use of the cluster and its machines (USAGE_SAMPLE_MS on the server). */
export const SAMPLE_MS = 5 * 60_000;

export const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 2_000,
        // A wrong token or a missing object will not get better by asking again.
        retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
      },
    },
  });

interface QueryOptions {
  /** Refetch interval; defaults to the live rate. */
  poll?: number | false;
  enabled?: boolean;
  /**
   * More of the query's identity than its path: the answer is cached per
   * distinct `scope`, and a change of it fetches afresh. For a path whose
   * content belongs to something the path does not name, e.g. the attempt
   * of a task.
   */
  scope?: readonly (string | number | boolean)[];
}

/** `GET path` as JSON, kept fresh by polling. */
export function useApiQuery<T>(path: string, { poll = POLL.live, enabled = true, scope = [] }: QueryOptions = {}): UseQueryResult<T, Error> {
  return useQuery<T, Error>({
    queryKey: [path, ...scope],
    queryFn: ({ signal }) => api<T>("GET", path, undefined, signal),
    refetchInterval: poll,
    enabled,
  });
}

/**
 * One page of a list. While the next page (or another filter) loads, the
 * previous one stays on screen, so that the table does not jump.
 */
export function usePagedQuery<T>(path: string, { poll = POLL.live, enabled = true }: QueryOptions = {}): UseQueryResult<Paged<T>, Error> {
  return useQuery<Paged<T>, Error>({
    queryKey: [path],
    queryFn: ({ signal }) => apiPage<T>(path, signal),
    refetchInterval: poll,
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** `GET path` as text. */
export function useTextQuery(path: string): UseQueryResult<string, Error> {
  return useQuery<string, Error>({ queryKey: [path], queryFn: ({ signal }) => getText(path, signal), staleTime: 60_000 });
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function notifySuccess(message: string): void {
  notifications.show({ message });
}

export function notifyError(error: unknown): void {
  notifications.show({ title: "That did not work", message: errorMessage(error), color: DANGER, autoClose: 8_000 });
}

interface ActionOptions<TArgs, TResult> {
  run: (args: TArgs) => Promise<TResult>;
  /** Shown as a notification when the action succeeds. */
  success: string | ((result: TResult, args: TArgs) => string);
  /** Path prefixes of the queries the action makes stale. */
  invalidates: string[];
  /** Handles a failure in place of the default error notification; return false to fall back to it. */
  onError?: (error: Error, args: TArgs) => boolean;
}

/** A change on the server: runs it, reports the outcome as a notification and refetches what it changed. */
export function useAction<TArgs = void, TResult = unknown>({ run, success, invalidates, onError }: ActionOptions<TArgs, TResult>) {
  const queryClient = useQueryClient();
  const lifetime = useContext(LoginLifetimeContext);
  return useMutation<TResult, Error, TArgs>({
    mutationFn: run,
    onSuccess: (result, args) => {
      if (!lifetime.ended) notifySuccess(typeof success === "function" ? success(result, args) : success);
    },
    onError: (error, args) => {
      if (lifetime.ended) return;
      // A 401 has already returned the user to the login screen.
      if (error instanceof ApiError && error.status === 401) return;
      if (!onError?.(error, args)) notifyError(error);
    },
    // Not awaited: the action is over when the server has answered, whether or not the lists have been read again.
    onSettled: () =>
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => invalidates.some((prefix) => String(queryKey[0]).startsWith(prefix)),
      }),
  });
}

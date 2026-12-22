import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { OPENAI_API, type ChatGPTAccount } from "./chatgpt.ts";

type Generate = NonNullable<LanguageModelMiddleware["wrapGenerate"]>;
type Streamed = Awaited<ReturnType<Parameters<Generate>[0]["doStream"]>>;
type Generated = Awaited<ReturnType<Generate>>;
type Content = Generated["content"][number];

/** Where people see what each app used of their ChatGPT subscription, and set limits. */
const USAGE_PAGE = "https://chatgpt.com/settings/usage";
/** What OpenAI refuses with these codes it will refuse again if it is asked again soon. */
const LEAVE_ALONE = new Map<string, (param: string | null) => string>([
  ["subscription_sharing_usage_limit_exceeded", () => `The limit of the ChatGPT subscription, or the limit set there for slaim, was reached: ${USAGE_PAGE} shows it.`],
  ["subscription_sharing_user_not_eligible", () => "OpenAI does not let slaim use the ChatGPT subscription of this account: the subscription, its workspace or a policy does not allow it."],
  ["subscription_sharing_unsupported_capability", (param) => `With a ChatGPT subscription OpenAI does not support something that slaim asks for${param ? `: it names "${param}"` : ", which may be the model"}.`],
]);
const BROKE_OFF = "OpenAI's answer broke off before its end.";

/**
 * A model that is paid from the ChatGPT subscription of this account. It is OpenAI's public
 * Responses API, called as OpenAI asks for with a subscription: nothing is stored
 * there, every answer is streamed, and the tools stand in a namespace. To
 * the caller it is a model like any other, with whole answers. With
 * `evenAtRest` it asks OpenAI also while the subscription is left alone.
 *
 * It is made for one run and belongs to the session of that moment: once
 * somebody has signed out, it asks for nothing more and no answer is used,
 * also if somebody else has signed in since.
 */
export function chatgptModel(name: string, account: ChatGPTAccount, fetch: typeof globalThis.fetch, evenAtRest: boolean): LanguageModel {
  const { since } = account.view();
  // The SDK wants a key; `asPlan` puts the access token in its place.
  const openai = createOpenAI({ apiKey: "the-chatgpt-plan", baseURL: OPENAI_API, fetch: asPlan(account, fetch, since, evenAtRest) });
  return wrapLanguageModel({
    model: openai(name),
    middleware: {
      // With `forceReasoning` also a model that the SDK does not know yet gets its reasoning back, and instructions as developer messages.
      transformParams: async ({ params }) => ({ ...params, includeRawChunks: true, providerOptions: { openai: { store: false, forceReasoning: true } } }),
      wrapGenerate: async ({ doStream, params }) => {
        try {
          const answer = await whole(await doStream());
          account.refuseUnless(since);
          return answer;
        } catch (e) {
          throw params.abortSignal?.aborted ? e : explained(e, account, since);
        }
      },
    },
  });
}

/** Sends a request with the subscription's access token, and to nobody but OpenAI. */
const asPlan = (account: ChatGPTAccount, fetch: typeof globalThis.fetch, since: number | null, evenAtRest: boolean): typeof globalThis.fetch => async (url, init) => {
  const access = await account.accessToken(since, evenAtRest);
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${access}`);
  const res = await fetch(url, { ...init, headers, body: withNamespace(String(init?.body)), redirect: "error" });
  if (res.status === 401) account.notAccepted(access);
  return res;
};

/** The SDK lists the tools one by one and has no option for this. It does keep the namespace that the model's calls come with. */
function withNamespace(body: string): string {
  const { tools, ...rest } = JSON.parse(body) as { tools?: unknown[] };
  if (!tools) return body;
  return JSON.stringify({ ...rest, tools: [{ type: "namespace", name: "slaim", description: "Reads and changes the state of the scheduler.", tools }] });
}

/** Reads a streamed answer to its end. It counts only if OpenAI said that it is complete. */
async function whole({ stream, request, response }: Streamed): Promise<Generated> {
  const content: Content[] = [];
  /** The texts and reasoning under way, by their ID in the stream. */
  const open = new Map<string, Extract<Content, { type: "text" | "reasoning" }>>();
  let warnings: Generated["warnings"] = [];
  let about: Generated["response"] = {};
  let completed = false;
  for await (const part of stream) {
    switch (part.type) {
      case "stream-start":
        warnings = part.warnings;
        break;
      case "response-metadata":
        about = { id: part.id, modelId: part.modelId, timestamp: part.timestamp };
        break;
      case "raw":
        // Said by OpenAI itself: the SDK makes the same of an incomplete answer if no reason is given.
        completed ||= (part.rawValue as { type?: string } | null)?.type === "response.completed";
        break;
      case "text-start":
      case "reasoning-start": {
        const block = { type: part.type === "text-start" ? "text" as const : "reasoning" as const, text: "", providerMetadata: part.providerMetadata };
        open.set(part.id, block);
        content.push(block);
        break;
      }
      case "text-delta":
      case "reasoning-delta":
        open.get(part.id)!.text += part.delta;
        break;
      case "text-end":
      case "reasoning-end":
        // The last word counts: only the end of a reasoning has its encrypted form, which goes back with the next request.
        if (part.providerMetadata) open.get(part.id)!.providerMetadata = part.providerMetadata;
        break;
      case "tool-call":
        content.push(part);
        break;
      case "error":
        throw part.error;
      case "finish": {
        const { unified, raw } = part.finishReason;
        if (unified === "interrupted") throw new Error(BROKE_OFF);
        if (!completed) throw new Error(`OpenAI did not complete its answer: ${raw ?? "it gave no reason"}.`);
        return { content, warnings, finishReason: part.finishReason, usage: part.usage, providerMetadata: part.providerMetadata, request, response: { ...about, headers: response?.headers } };
      }
    }
  }
  throw new Error(BROKE_OFF);
}

interface OpenAIError {
  message?: string;
  code?: string | null;
  param?: unknown;
}

/** Says what went wrong, and leaves the subscription alone for a while if it is of no use to ask again. */
function explained(e: unknown, account: ChatGPTAccount, since: number | null): unknown {
  // OpenAI's own words are in different places: in the answer to a refused request, in a stream that had just begun, or in the error itself.
  const { data, statusCode, responseBody } = e as { data?: { error?: OpenAIError; response?: { error?: OpenAIError } }; statusCode?: number; responseBody?: string };
  const error = data?.error ?? data?.response?.error ?? (e as OpenAIError);
  const leaveAlone = LEAVE_ALONE.get(error.code ?? "");
  if (leaveAlone) {
    // The name of a field, and no other text of OpenAI's: admins are shown it as it is.
    const reason = leaveAlone(typeof error.param === "string" && /^[\w.[\]-]{1,60}$/.test(error.param) ? error.param : null);
    account.leaveAlone(since, reason);
    return new Error(reason, { cause: e });
  }
  // What `fetch` says when a connection is lost during an answer; if that was at its very beginning, the SDK has put it into an error of its own.
  if ([e, (e as Error).cause].some((x) => (x as Error | undefined)?.message === "terminated")) return new Error(BROKE_OFF, { cause: e });
  const text = refusalText(responseBody) ?? error.message;
  const code = error.code ?? (statusCode && `HTTP ${statusCode}`);
  return code ? new Error(`${text} (${code})`, { cause: e }) : e;
}

/** What is refused before the API itself sees it comes as `{"detail": "…"}`. */
function refusalText(body: string | undefined): string | undefined {
  try {
    const { detail } = JSON.parse(body ?? "") as { detail?: unknown };
    return typeof detail === "string" ? detail : undefined;
  } catch {
    return undefined;
  }
}

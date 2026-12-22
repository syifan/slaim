import { ActionIcon, Box, Button, Group, NativeSelect, PasswordInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { AgentModel, ChatGPT, Settings } from "../api/types.ts";
import { PROVIDERS } from "./agent.tsx";
import { Notice, StateChip } from "./bits.tsx";
import { ChatGPTConnection } from "./ChatGPTConnection.tsx";
import { confirmDestructive } from "./confirm.tsx";

const SETTINGS = "/api/admin/settings";
const MODELS = `${SETTINGS}/agentModels`;

const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

const STOPS =
  "The policy agent stops: a run in progress is stopped, and it starts no more. The global queue stands still, so new tasks wait there, while tasks already in machines' queues still start. Sessions and intents get no answer until it has a model again.";

/** A change of the list. The server answers with the settings as they are then, which show at once. */
function useChange<TArgs = void>(run: (args: TArgs) => Promise<Settings>, success: string, changes: string[]) {
  const queryClient = useQueryClient();
  return useAction({
    run: async (args: TArgs) => void queryClient.setQueryData([SETTINGS], await run(args)),
    success,
    invalidates: changes,
  });
}

/**
 * The policy agent's models, in the order it tries them in: to add, change,
 * move, test and remove. `changes` are the queries that a change makes stale.
 */
export function AgentModels({ settings: { agentModels: models, chatgpt }, changes }: { settings: Settings; changes: string[] }) {
  const [adding, setAdding] = useState(false);
  const order = useChange((ids: number[]) => api<Settings>("PUT", MODELS, { ids }), "Order saved", changes);
  const addPlan = useChange(() => api<Settings>("POST", MODELS, { provider: "chatgpt" }), "Model added", changes);
  const move = (from: number, to: number) => {
    const ids = models.map((m) => m.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    order.mutate(ids);
  };

  const isOn = (list: AgentModel[]) => list.some((m) => m.provider !== "chatgpt" || chatgpt.state !== "none");
  const on = isOn(models);
  /** What follows for the agent if only these models are left. */
  const follows = (left: AgentModel[]) => (isOn(left) ? "The policy agent goes on with the other models." : on ? STOPS : "The policy agent is off already.");

  // There is one sign-in for all: it is shown with the first model that uses it, or with the one that is to be the first.
  const usesPlan = models.find((m) => m.provider === "chatgpt")?.id;
  const signIn = (
    <ChatGPTConnection
      chatgpt={chatgpt}
      changes={changes}
      signingOut={usesPlan === undefined ? "Nothing uses the ChatGPT plan at the moment." : follows(models.filter((m) => m.provider !== "chatgpt"))}
    />
  );

  return (
    <>
      <Group gap="xs">
        <StateChip state={on ? "enabled" : "disabled"} />
        <Text size="sm">{on ? "The agent is on." : `The agent is off: ${models.length ? "nobody is signed in to ChatGPT" : "it has no model"}. Sessions wait for an answer until that changes.`}</Text>
      </Group>
      {models.length > 0 && (
        <Box component="ol" className="rule-list" p={0} m={0} style={{ listStyle: "none" }}>
          {models.map((m, i) => {
            const others = models.filter((o) => o !== m);
            return (
              <Entry
                key={m.id}
                model={m}
                place={i + 1}
                chatgpt={chatgpt}
                changes={changes}
                signIn={usesPlan === undefined || usesPlan === m.id ? signIn : null}
                removing={follows(others)}
                alone={!isOn(others)}
                onUp={i > 0 ? () => move(i, i - 1) : null}
                onDown={i < models.length - 1 ? () => move(i, i + 1) : null}
                moving={order.isPending}
              />
            );
          })}
        </Box>
      )}
      {chatgpt.state === "connected" && usesPlan === undefined && !adding && (
        <Notice tone="warning" title="Your ChatGPT plan is not in the list">
          <Stack gap="xs" align="flex-start">
            <span>Somebody signed in to ChatGPT{chatgpt.email && <> as <b>{chatgpt.email}</b></>}, but the agent uses the plan only once it is a model in this list.</span>
            <Button size="sm" loading={addPlan.isPending} onClick={() => addPlan.mutate()}>Add the ChatGPT plan</Button>
          </Stack>
        </Notice>
      )}
      {adding ? (
        <ModelForm label="New model" signIn={usesPlan === undefined ? signIn : null} changes={changes} onClose={() => setAdding(false)} />
      ) : (
        <Button variant={models.length ? "default" : "filled"} style={{ alignSelf: "flex-start" }} onClick={() => setAdding(true)}>Add model</Button>
      )}
    </>
  );
}

interface EntryProps {
  model: AgentModel;
  /** Counted from 1. */
  place: number;
  chatgpt: ChatGPT;
  changes: string[];
  /** The sign-in to ChatGPT, if its place is with this model. */
  signIn: ReactNode;
  /** What follows from removing it. */
  removing: string;
  /** No other model can be used. */
  alone: boolean;
  /** Null at the end of the list. */
  onUp: (() => void) | null;
  onDown: (() => void) | null;
  moving: boolean;
}

function Entry({ model, place, chatgpt, changes, signIn, removing, alone, onUp, onDown, moving }: EntryProps) {
  const [editing, setEditing] = useState(false);
  const queryClient = useQueryClient();
  const remove = useChange(() => api<Settings>("DELETE", `${MODELS}/${model.id}`), "Model removed", changes);
  // Not an action with a notification: the answer stays on the page, next to the model it is about.
  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; error?: string }>("POST", `${MODELS}/${model.id}/test`),
    // It may show that the ChatGPT plan can be used again, or not any more.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: [SETTINGS] }),
  });
  const onPlan = model.provider === "chatgpt";
  const name = `${PROVIDERS[model.provider]} · ${model.model ?? DEFAULT_OPENAI_MODEL}`;
  const state = !onPlan
    ? `API key ${model.apiKeyHint}${model.baseURL ? `, at ${model.baseURL}` : ""}`
    : chatgpt.state === "none" ? "Passed over until somebody signs in to ChatGPT." : signIn ? null : "It uses the ChatGPT account above.";

  return (
    <Stack component="li" gap="xs" align="flex-start">
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm" w="100%">
        <Box miw={0} style={{ overflowWrap: "anywhere" }}>
          <Text fw={600}>{place}. {name}</Text>
          {state && <Text size="sm" c="dimmed">{state}</Text>}
        </Box>
        <Group gap={6} wrap="nowrap">
          <ActionIcon variant="default" size="lg" aria-label={`Move model ${place} up`} disabled={!onUp || moving} onClick={() => onUp?.()}><IconArrowUp size={18} /></ActionIcon>
          <ActionIcon variant="default" size="lg" aria-label={`Move model ${place} down`} disabled={!onDown || moving} onClick={() => onDown?.()}><IconArrowDown size={18} /></ActionIcon>
        </Group>
      </Group>
      {editing ? (
        <ModelForm label={`Model ${place}`} saved={model} signIn={signIn} changes={changes} offUntilSignIn={alone && chatgpt.state === "none"} onClose={() => (setEditing(false), test.reset())} />
      ) : (
        <>
          {onPlan && signIn}
          <Group gap="xs">
            <Button variant="default" size="sm" aria-label={`Edit model ${place}`} onClick={() => setEditing(true)}>Edit</Button>
            <Button variant="default" size="sm" aria-label={`Test connection of model ${place}`} loading={test.isPending} onClick={() => test.mutate()}>Test connection</Button>
            <Button
              variant="default"
              size="sm"
              aria-label={`Remove model ${place}`}
              onClick={() =>
                confirmDestructive({
                  title: `Remove ${name}?`,
                  message: `${removing}${onPlan ? "" : ` slaim forgets the API key (${model.apiKeyHint}).`}`,
                  confirmLabel: "Remove",
                  onConfirm: () => remove.mutate(),
                })
              }
            >
              Remove
            </Button>
          </Group>
          {test.data && (test.data.ok ? <Notice tone="good" title="The model answered" /> : <Notice tone="bad" title="The test failed">{test.data.error}</Notice>)}
          {test.error && <Notice tone="bad" title="The test failed">{test.error.message}</Notice>}
        </>
      )}
    </Stack>
  );
}

interface ModelFormProps {
  label: string;
  /** The model to change; without it a new one is added. */
  saved?: AgentModel;
  /** The sign-in to ChatGPT, unless its place is with another model. */
  signIn: ReactNode;
  changes: string[];
  /** Whether the agent is off once this model is on the ChatGPT plan, as nobody is signed in and it has no other. */
  offUntilSignIn?: boolean;
  onClose: () => void;
}

/** It closes once the model is saved, and the key that was typed goes with it. */
function ModelForm({ label, saved, signIn, changes, offUntilSignIn, onClose }: ModelFormProps) {
  const [form, setForm] = useState({ provider: saved?.provider ?? "openai", model: saved?.model ?? "", baseURL: saved?.baseURL ?? "", apiKey: "" });
  const set = (change: Partial<typeof form>) => setForm((current) => ({ ...current, ...change }));
  const save = useChange(
    (body: object) => (saved ? api<Settings>("PUT", `${MODELS}/${saved.id}`, body) : api<Settings>("POST", MODELS, body)),
    saved ? "Model saved" : "Model added",
    changes,
  );
  const onPlan = form.provider === "chatgpt";
  // What is left out is not set; a key that is left out stays.
  const write = () =>
    save.mutate(
      { provider: form.provider, model: form.model.trim() || undefined, ...(onPlan ? {} : { baseURL: form.baseURL.trim() || undefined, apiKey: form.apiKey || undefined }) },
      { onSuccess: onClose },
    );
  const hint = saved?.apiKeyHint;
  // The stored key goes to no other server than it was entered for.
  const keepsKey = hint && form.provider === saved?.provider && form.baseURL.trim() === (saved.baseURL ?? "");
  const submit = () => {
    if (!onPlan || !hint) return write();
    confirmDestructive({
      title: "Change to the ChatGPT plan?",
      message: `The plan takes no API key, so slaim forgets the one that is stored (${hint}). To change back, you have to enter a key again.${offUntilSignIn ? " The policy agent stops until somebody signs in to ChatGPT." : ""}`,
      confirmLabel: "Change and remove key",
      onConfirm: write,
    });
  };

  return (
    <form aria-label={label} style={{ width: "100%" }} onSubmit={(e) => (e.preventDefault(), submit())}>
      <Stack gap="sm" align="flex-start">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" w="100%">
          <NativeSelect
            label="Provider"
            data={Object.entries(PROVIDERS).map(([value, label]) => ({ value, label }))}
            value={form.provider}
            // A key that was typed for one provider must not go to another.
            onChange={(e) => set({ provider: e.currentTarget.value as AgentModel["provider"], apiKey: "" })}
          />
          <TextInput
            label="Model"
            placeholder={form.provider === "anthropic" ? "required" : DEFAULT_OPENAI_MODEL}
            value={form.model}
            autoCapitalize="none"
            onChange={(e) => set({ model: e.currentTarget.value })}
          />
          {!onPlan && (
            <>
              <TextInput
                label="Base URL"
                description="Only for another server that speaks the provider's API."
                placeholder="the provider's own"
                value={form.baseURL}
                autoCapitalize="none"
                onChange={(e) => set({ baseURL: e.currentTarget.value })}
              />
              <PasswordInput
                label="API key"
                description="Write-only: it is stored on the head and never shown again."
                placeholder={keepsKey ? "leave empty to keep the current key" : hint ? "enter it again for another provider or base URL" : "required"}
                value={form.apiKey}
                autoComplete="off"
                onChange={(e) => set({ apiKey: e.currentTarget.value })}
              />
            </>
          )}
        </SimpleGrid>
        {onPlan && (signIn ?? <Text size="sm">It uses the ChatGPT account of the other model on the plan.</Text>)}
        {onPlan && signIn && saved?.provider !== "chatgpt" && <Text size="sm">Signing in is not enough: press {saved ? "Save" : "Add"} to use the ChatGPT plan here. You can sign in before that or after.</Text>}
        <Group gap="xs">
          <Button type="submit" loading={save.isPending}>{saved ? "Save" : "Add"}</Button>
          <Button variant="default" onClick={onClose}>Cancel</Button>
        </Group>
      </Stack>
    </form>
  );
}

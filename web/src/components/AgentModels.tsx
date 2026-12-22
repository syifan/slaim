import { ActionIcon, Box, Button, Group, NativeSelect, PasswordInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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

const onSubscription = (model: { provider: AgentModel["provider"] }) => model.provider === "chatgpt";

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
  // There is one sign-in for all models on the subscription, shown with the first of them. It comes and goes with them.
  const subscribed = models.filter(onSubscription);
  // The page may have been loaded again while the admin was at ChatGPT: the sign-in goes on.
  const [adding, setAdding] = useState(!subscribed.length && chatgpt.signInUrl !== null);
  const [notRevoked, setNotRevoked] = useState(false);
  const order = useChange((ids: number[]) => api<Settings>("PUT", MODELS, { ids }), "Order saved", changes);
  const move = (from: number, to: number) => {
    const ids = models.map((m) => m.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    order.mutate(ids);
  };

  const isOn = (list: AgentModel[]) => list.some((m) => !onSubscription(m) || chatgpt.state !== "none");
  const on = isOn(models);
  /** What follows from removing this model. */
  const removing = (model: AgentModel) =>
    [
      isOn(models.filter((m) => m !== model)) ? "The policy agent goes on with the other models." : on ? STOPS : "The policy agent is off already.",
      !onSubscription(model) ? `slaim forgets the API key (${model.apiKeyHint}).` : subscribed.length === 1 && chatgpt.state !== "none" && "slaim signs out of ChatGPT.",
    ].filter(Boolean).join(" ");

  return (
    <>
      <Group gap="xs">
        <StateChip state={on ? "enabled" : "disabled"} />
        <Text size="sm">{on ? "The agent is on." : `The agent is off: ${models.length ? "nobody is signed in to ChatGPT" : "it has no model"}. Sessions wait for an answer until that changes.`}</Text>
      </Group>
      {models.length > 0 && (
        <Box component="ol" className="rule-list" p={0} m={0} style={{ listStyle: "none" }}>
          {models.map((m, i) => (
            <Entry
              key={m.id}
              model={m}
              place={i + 1}
              chatgpt={chatgpt}
              connection={m === subscribed[0]}
              changes={changes}
              removing={removing(m)}
              onNotRevoked={() => setNotRevoked(true)}
              onUp={i > 0 ? () => move(i, i - 1) : null}
              onDown={i < models.length - 1 ? () => move(i, i + 1) : null}
              moving={order.isPending}
            />
          ))}
        </Box>
      )}
      {notRevoked && (
        <Notice tone="warning" title="OpenAI could not be told" onClose={() => setNotRevoked(false)}>slaim has forgotten the sign-in, but OpenAI may keep the session. To end it there, disconnect slaim in ChatGPT's settings.</Notice>
      )}
      {adding ? (
        <ModelForm label="New model" chatgpt={chatgpt} signsIn={!subscribed.length && chatgpt.state !== "connected"} changes={changes} onClose={() => setAdding(false)} />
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
  /** Whether the ChatGPT account is shown here. */
  connection: boolean;
  changes: string[];
  /** What follows from removing it. */
  removing: string;
  /** Its removal signed out of ChatGPT, but OpenAI could not be told. */
  onNotRevoked: () => void;
  /** Null at the end of the list. */
  onUp: (() => void) | null;
  onDown: (() => void) | null;
  moving: boolean;
}

function Entry({ model, place, chatgpt, connection, changes, removing, onNotRevoked, onUp, onDown, moving }: EntryProps) {
  const [editing, setEditing] = useState(false);
  const queryClient = useQueryClient();
  const remove = useChange(
    async () => {
      const { revoked, ...settings } = await api<Settings & { revoked?: boolean }>("DELETE", `${MODELS}/${model.id}`);
      if (revoked === false) onNotRevoked();
      return settings;
    },
    "Model removed",
    changes,
  );
  // Not an action with a notification: the answer stays on the page, next to the model it is about.
  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; error?: string }>("POST", `${MODELS}/${model.id}/test`),
    // It may show that the ChatGPT subscription can be used again, or not any more.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: [SETTINGS] }),
  });
  const name = `${PROVIDERS[model.provider]} · ${model.model ?? DEFAULT_OPENAI_MODEL}`;
  const state = !onSubscription(model)
    ? `API key ${model.apiKeyHint}${model.baseURL ? `, at ${model.baseURL}` : ""}`
    : chatgpt.state === "none" ? "Passed over until somebody signs in to ChatGPT." : connection ? null : "It uses the same ChatGPT account.";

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
      {connection && <ChatGPTConnection chatgpt={chatgpt} changes={changes} />}
      {editing ? (
        <ModelForm label={`Model ${place}`} saved={model} chatgpt={chatgpt} changes={changes} onClose={() => (setEditing(false), test.reset())} />
      ) : (
        <>
          <Group gap="xs">
            <Button variant="default" size="sm" aria-label={`Edit model ${place}`} onClick={() => setEditing(true)}>Edit</Button>
            <Button variant="default" size="sm" aria-label={`Test connection of model ${place}`} loading={test.isPending} onClick={() => test.mutate()}>Test connection</Button>
            <Button
              variant="default"
              size="sm"
              aria-label={`Remove model ${place}`}
              loading={remove.isPending}
              onClick={() =>
                confirmDestructive({
                  title: `Remove ${name}?`,
                  message: removing,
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
  chatgpt: ChatGPT;
  /** A new model on the ChatGPT subscription is added by signing in, as nobody has yet. */
  signsIn?: boolean;
  changes: string[];
  onClose: () => void;
}

/** It closes once the model is saved, and the key that was typed goes with it. */
function ModelForm({ label, saved, chatgpt, signsIn, changes, onClose }: ModelFormProps) {
  const [form, setForm] = useState({
    provider: saved?.provider ?? (signsIn && chatgpt.signInUrl ? "chatgpt" : "openai"),
    model: saved?.model ?? "",
    baseURL: saved?.baseURL ?? "",
    apiKey: "",
  });
  const set = (change: Partial<typeof form>) => setForm((current) => ({ ...current, ...change }));
  const save = useChange(
    (body: object) => (saved ? api<Settings>("PUT", `${MODELS}/${saved.id}`, body) : api<Settings>("POST", MODELS, body)),
    saved ? "Model saved" : "Model added",
    changes,
  );
  const subscription = onSubscription(form);
  // What is left out is not set; a key that is left out stays.
  const submit = () =>
    save.mutate(
      { provider: form.provider, model: form.model.trim() || undefined, ...(subscription ? {} : { baseURL: form.baseURL.trim() || undefined, apiKey: form.apiKey || undefined }) },
      { onSuccess: onClose },
    );
  const hint = saved?.apiKeyHint;
  // The stored key goes to no other server than it was entered for.
  const keepsKey = hint && form.provider === saved?.provider && form.baseURL.trim() === (saved.baseURL ?? "");
  // The subscription comes and goes with the sign-in: no saved model changes to it or from it, and while one waits for the sign-in there is no other.
  const offersSubscription = saved ? subscription : signsIn || chatgpt.state !== "none";
  const providers = Object.entries(PROVIDERS).filter(([value]) => (value === "chatgpt" ? offersSubscription : !saved || !subscription));

  return (
    <form aria-label={label} style={{ width: "100%" }} onSubmit={(e) => (e.preventDefault(), submit())}>
      <Stack gap="sm" align="flex-start">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" w="100%">
          <NativeSelect
            label="Provider"
            data={providers.map(([value, label]) => ({ value, label }))}
            value={form.provider}
            // A key that was typed for one provider must not go to another.
            onChange={(e) => set({ provider: e.currentTarget.value as AgentModel["provider"], apiKey: "" })}
          />
          {!(subscription && signsIn) && (
            <TextInput
              label="Model"
              placeholder={form.provider === "anthropic" ? "required" : DEFAULT_OPENAI_MODEL}
              value={form.model}
              autoCapitalize="none"
              onChange={(e) => set({ model: e.currentTarget.value })}
            />
          )}
          {!subscription && (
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
        {subscription && signsIn && <ChatGPTConnection chatgpt={chatgpt} changes={changes} onSignedIn={onClose} />}
        <Group gap="xs">
          {!(subscription && signsIn) && <Button type="submit" loading={save.isPending}>{saved ? "Save" : "Add"}</Button>}
          <Button variant="default" onClick={onClose}>Cancel</Button>
        </Group>
      </Stack>
    </form>
  );
}

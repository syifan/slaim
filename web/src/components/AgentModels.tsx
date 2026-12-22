import { ActionIcon, Box, Button, Group, NativeSelect, PasswordInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { AgentModel, ChatGPTAccount, ChatGPTSignIn, Settings } from "../api/types.ts";
import { PROVIDERS } from "./agent.tsx";
import { Notice, StateChip } from "./bits.tsx";
import { AddSubscription, Subscription } from "./ChatGPT.tsx";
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
  const { signIn } = chatgpt;
  const accountOf = (model: AgentModel) => chatgpt.accounts.find((a) => a.id === model.account);
  // A sign-in under way belongs to the model whose account it is about, or else to a new one.
  const signInOfNew = signIn && !models.some((m) => m.account === signIn.account) ? signIn : null;
  // The page may have been loaded again while the admin was at ChatGPT: the sign-in goes on.
  const [adding, setAdding] = useState(signInOfNew !== null);
  const [notRevoked, setNotRevoked] = useState(false);
  const order = useChange((ids: number[]) => api<Settings>("PUT", MODELS, { ids }), "Order saved", changes);
  const move = (from: number, to: number) => {
    const ids = models.map((m) => m.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    order.mutate(ids);
  };

  /** What follows from removing this model. */
  const removing = (model: AgentModel) => {
    const account = accountOf(model);
    return [
      models.length > 1 ? "The policy agent goes on with the other models." : STOPS,
      model.apiKeyHint !== null && `slaim forgets the API key (${model.apiKeyHint}).`,
      account && models.filter((m) => m.account === account.id).length === 1 && `slaim signs out of ChatGPT${account.email ? ` (${account.email})` : ""}.`,
    ].filter(Boolean).join(" ");
  };
  /** The place of an earlier model that is signed in with the same email. */
  const alsoAt = (at: number) => {
    const email = accountOf(models[at]!)?.email;
    const first = models.findIndex((m) => email && accountOf(m)?.email === email);
    return first >= 0 && first < at ? first + 1 : null;
  };

  return (
    <>
      <Group gap="xs">
        <StateChip state={models.length ? "enabled" : "disabled"} />
        <Text size="sm">{models.length ? "The agent is on." : "The agent is off: it has no model. Sessions wait for an answer until that changes."}</Text>
      </Group>
      {models.length > 0 && (
        <Box component="ol" className="rule-list" p={0} m={0} style={{ listStyle: "none" }}>
          {models.map((m, i) => (
            <Entry
              key={m.id}
              model={m}
              place={i + 1}
              account={accountOf(m)}
              signIn={signIn?.account === m.account ? signIn : null}
              alsoAt={alsoAt(i)}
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
        <ModelForm label="New model" chatgpt={{ signedOut: chatgpt.accounts.filter((a) => a.state === "none"), signIn: signInOfNew }} changes={changes} onClose={() => setAdding(false)} />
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
  /** Its ChatGPT account, if it is on a subscription. */
  account: ChatGPTAccount | undefined;
  /** The sign-in to that account that this admin has begun, if any. */
  signIn: ChatGPTSignIn | null;
  alsoAt: number | null;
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

function Entry({ model, place, account, signIn, alsoAt, changes, removing, onNotRevoked, onUp, onDown, moving }: EntryProps) {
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
    // It may show that a ChatGPT subscription can be used again, or not any more.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: [SETTINGS] }),
  });
  const name = `${PROVIDERS[model.provider]} · ${model.model ?? DEFAULT_OPENAI_MODEL}`;

  return (
    <Stack component="li" gap="xs" align="flex-start">
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm" w="100%">
        <Box miw={0} style={{ overflowWrap: "anywhere" }}>
          <Text fw={600}>{place}. {name}</Text>
          {model.apiKeyHint !== null && <Text size="sm" c="dimmed">API key {model.apiKeyHint}{model.baseURL && `, at ${model.baseURL}`}</Text>}
        </Box>
        <Group gap={6} wrap="nowrap">
          <ActionIcon variant="default" size="lg" aria-label={`Move model ${place} up`} disabled={!onUp || moving} onClick={() => onUp?.()}><IconArrowUp size={18} /></ActionIcon>
          <ActionIcon variant="default" size="lg" aria-label={`Move model ${place} down`} disabled={!onDown || moving} onClick={() => onDown?.()}><IconArrowDown size={18} /></ActionIcon>
        </Group>
      </Group>
      {account && <Subscription account={account} alsoAt={alsoAt} signIn={signIn} changes={changes} />}
      {editing ? (
        <ModelForm label={`Model ${place}`} saved={model} changes={changes} onClose={() => (setEditing(false), test.reset())} />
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
  /** For a new one, which is added on a ChatGPT subscription by signing in: the accounts that were signed out, and the sign-in under way. */
  chatgpt?: { signedOut: ChatGPTAccount[]; signIn: ChatGPTSignIn | null };
  changes: string[];
  onClose: () => void;
}

/** It closes once the model is saved, and the key that was typed goes with it. */
function ModelForm({ label, saved, chatgpt, changes, onClose }: ModelFormProps) {
  const [form, setForm] = useState({
    provider: saved?.provider ?? (chatgpt?.signIn ? "chatgpt" : "openai"),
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
  const subscription = form.provider === "chatgpt";
  // What is left out is not set; a key that is left out stays.
  const submit = () =>
    save.mutate(
      { provider: form.provider, model: form.model.trim() || undefined, ...(subscription ? {} : { baseURL: form.baseURL.trim() || undefined, apiKey: form.apiKey || undefined }) },
      { onSuccess: onClose },
    );
  const hint = saved?.apiKeyHint;
  // The stored key goes to no other server than it was entered for.
  const keepsKey = hint && form.provider === saved?.provider && form.baseURL.trim() === (saved.baseURL ?? "");
  // A subscription comes and goes with its sign-in: no saved model changes to one or from it.
  const providers = Object.entries(PROVIDERS).filter(([value]) => !saved || (value === "chatgpt") === subscription);
  const signsIn = subscription && chatgpt;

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
          {!signsIn && (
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
        {signsIn && <AddSubscription accounts={signsIn.signedOut} signIn={signsIn.signIn} changes={changes} onSignedIn={onClose} />}
        <Group gap="xs">
          {!signsIn && <Button type="submit" loading={save.isPending}>{saved ? "Save" : "Add"}</Button>}
          <Button variant="default" onClick={onClose}>Cancel</Button>
        </Group>
      </Stack>
    </form>
  );
}

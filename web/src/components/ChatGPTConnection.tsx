import { Anchor, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { ChatGPT } from "../api/types.ts";
import { when } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";

const PATH = "/api/admin/chatgpt";

const EXPECTED = "After you allow slaim there, your browser shows a page that will not load. That is expected: copy its address and paste it here.";

/**
 * The ChatGPT account whose subscription pays for the policy agent, and
 * signing in to it, which adds the subscription to the models. `changes` are
 * the queries that makes stale.
 */
export function ChatGPTConnection({ chatgpt, changes, onSignedIn }: { chatgpt: ChatGPT; changes: string[]; onSignedIn?: () => void }) {
  const { state, email, since, restsUntil, restReason, signInUrl } = chatgpt;
  const [address, setAddress] = useState("");
  const start = useAction({
    run: (newAccount: boolean) => api<{ url: string }>("POST", `${PATH}/sign-in`, { newAccount }),
    success: "Go on in ChatGPT, then come back here",
    invalidates: changes,
  });
  const finish = useAction({
    run: () => api("POST", `${PATH}/callback`, { address }),
    success: "Signed in to ChatGPT",
    invalidates: changes,
    // Shown below, where it stays.
    onError: () => true,
  });

  const begin = (newAccount: boolean) => {
    finish.reset();
    setAddress("");
    // Opened within the click, or the browser takes it for a pop-up; where it leads is known only once the head has answered.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    start.mutate(newAccount, { onSuccess: ({ url }) => tab?.location.replace(url), onError: () => tab?.close() });
  };
  const paste = () => {
    if (address.trim() && !finish.isPending) finish.mutate(undefined, { onSuccess: () => (setAddress(""), onSignedIn?.()) });
  };
  return (
    <Stack gap="sm" align="flex-start" w="100%">
      {state === "connected" ? (
        <>
          <Group gap="xs">
            <StateChip state="connected" />
            <Text size="sm">Signed in to ChatGPT{email && <> as <b>{email}</b></>}, {when(since)}</Text>
          </Group>
          {restsUntil && (
            <Notice tone="warning" title="The subscription cannot be used at the moment">
              {restReason} slaim leaves it alone until {when(restsUntil)}; Test connection asks again now.
            </Notice>
          )}
          <Button component="a" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" variant="default" rightSection={<IconExternalLink size={16} />}>Manage usage</Button>
        </>
      ) : (
        <>
          {state === "expired" ? (
            <Notice tone="bad" title="Sign in again">OpenAI has ended the session{email && ` of ${email}`}. Until somebody signs in again, the ChatGPT subscription cannot be used.</Notice>
          ) : (
            <Text size="sm">Sign in with the ChatGPT account whose subscription is to pay for the agent. ChatGPT opens in a new tab. {!signInUrl && EXPECTED}</Text>
          )}
          <Group gap="xs">
            <Button variant={signInUrl ? "default" : "filled"} loading={start.isPending} onClick={() => begin(false)}>{state === "expired" ? "Sign in again" : "Continue with ChatGPT"}</Button>
            {email && <Button variant="default" disabled={start.isPending} onClick={() => begin(true)}>Use another account</Button>}
          </Group>
          {signInUrl && (
            <Stack gap="xs" w="100%">
              <Text size="sm">
                <Anchor href={signInUrl} target="_blank" rel="noreferrer" inherit>Go on in ChatGPT</Anchor> if its tab is not open. {EXPECTED}
              </Text>
              <TextInput
                label="Address of the page that does not load"
                placeholder="http://127.0.0.1:…"
                value={address}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setAddress(e.currentTarget.value)}
                // The settings around this are a form of their own, which Enter would save.
                onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), paste())}
              />
              <Button onClick={paste} loading={finish.isPending} disabled={!address.trim()} style={{ alignSelf: "flex-start" }}>Finish signing in</Button>
            </Stack>
          )}
          {finish.error && <Notice tone="bad" title="You are not signed in">{finish.error.message}</Notice>}
        </>
      )}
      <Text size="xs" c="dimmed">
        Every run is paid from the subscription of the person who signed in, together with their own use of ChatGPT and Codex. OpenAI's terms do not allow making an account available to others, so this suits a slaim that you use alone. For a team, use an API key.
      </Text>
    </Stack>
  );
}

import { Anchor, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { ChatGPT } from "../api/types.ts";
import { when } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";
import { confirmDestructive } from "./confirm.tsx";

const PATH = "/api/admin/chatgpt";

const EXPECTED = "After you allow slaim there, your browser shows a page that will not load. That is expected: copy its address and paste it here.";

/**
 * The ChatGPT account whose plan pays for the policy agent: signing in and
 * out. `changes` are the queries that makes stale, `signingOut` says what
 * follows from a sign-out.
 */
export function ChatGPTConnection({ chatgpt, changes, signingOut }: { chatgpt: ChatGPT; changes: string[]; signingOut: string }) {
  const { state, email, since, restsUntil, signInUrl } = chatgpt;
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
  const signOut = useAction({ run: () => api<{ revoked: boolean }>("DELETE", PATH), success: "Signed out of ChatGPT", invalidates: changes });

  const begin = (newAccount: boolean) => {
    finish.reset();
    signOut.reset();
    setAddress("");
    // Opened within the click, or the browser takes it for a pop-up; where it leads is known only once the head has answered.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    start.mutate(newAccount, { onSuccess: ({ url }) => tab?.location.replace(url), onError: () => tab?.close() });
  };
  const paste = () => {
    if (address.trim() && !finish.isPending) finish.mutate(undefined, { onSuccess: () => setAddress("") });
  };
  const signOutButton = (
    <Button
      variant="default"
      loading={signOut.isPending}
      onClick={() => confirmDestructive({ title: "Sign out of ChatGPT?", message: signingOut, confirmLabel: "Sign out", onConfirm: () => signOut.mutate() })}
    >
      Sign out
    </Button>
  );

  return (
    <Stack gap="sm" align="flex-start" w="100%">
      {state === "connected" ? (
        <>
          <Group gap="xs">
            <StateChip state="connected" />
            <Text size="sm">Using ChatGPT plan{email && <> of <b>{email}</b></>}, signed in {when(since)}</Text>
          </Group>
          {restsUntil && (
            <Notice tone="warning" title="The limit was reached">
              The plan's limit, or the one set there for slaim, was reached. slaim leaves the plan alone until {when(restsUntil)}; Test connection asks again now.
            </Notice>
          )}
          <Group gap="xs">
            <Button component="a" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" variant="default" rightSection={<IconExternalLink size={16} />}>Manage usage</Button>
            {signOutButton}
          </Group>
        </>
      ) : (
        <>
          {state === "expired" ? (
            <Notice tone="bad" title="Sign in again">OpenAI has ended the session{email && ` of ${email}`}. Until somebody signs in again, the ChatGPT plan cannot be used.</Notice>
          ) : (
            <Text size="sm">Sign in with the ChatGPT account whose plan is to pay for the agent. ChatGPT opens in a new tab. {!signInUrl && EXPECTED}</Text>
          )}
          <Group gap="xs">
            <Button variant={signInUrl ? "default" : "filled"} loading={start.isPending} onClick={() => begin(false)}>{state === "expired" ? "Sign in again" : "Continue with ChatGPT"}</Button>
            {email && <Button variant="default" disabled={start.isPending} onClick={() => begin(true)}>Use another account</Button>}
            {state === "expired" && signOutButton}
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
      {signOut.data?.revoked === false && state === "none" && (
        <Notice tone="warning" title="OpenAI could not be told">slaim has forgotten the sign-in, but OpenAI may keep the session. To end it there, disconnect slaim in ChatGPT's settings.</Notice>
      )}
      <Text size="xs" c="dimmed">
        Every run is paid from the plan of the person who signed in, together with their own use of ChatGPT and Codex. OpenAI's terms do not allow making an account available to others, so this suits a slaim that you use alone. For a team, use an API key.
      </Text>
    </Stack>
  );
}

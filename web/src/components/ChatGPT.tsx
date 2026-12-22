import { Anchor, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { ChatGPTAccount, ChatGPTSignIn } from "../api/types.ts";
import { when } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";

const PATH = "/api/admin/chatgpt";

const EXPECTED = "After you allow slaim there, your browser shows a page that will not load. That is expected: copy its address and paste it here.";

interface SignInProps {
  /** Which accounts to offer; null for one that slaim does not know yet, which the admin chooses at ChatGPT. */
  offers: { label: string; account: string | null }[];
  /** The sign-in this admin has begun here, if any. */
  signIn: ChatGPTSignIn | null;
  /** The queries that a sign-in makes stale. */
  changes: string[];
  onSignedIn?: () => void;
}

function SignIn({ offers, signIn, changes, onSignedIn }: SignInProps) {
  const [address, setAddress] = useState("");
  const start = useAction({
    run: (account: string | null) => api<{ url: string }>("POST", `${PATH}/sign-in`, { account }),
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

  const begin = (account: string | null) => {
    finish.reset();
    setAddress("");
    // Opened within the click, or the browser takes it for a pop-up; where it leads is known only once the head has answered.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    start.mutate(account, { onSuccess: ({ url }) => tab?.location.replace(url), onError: () => tab?.close() });
  };
  const paste = () => {
    if (address.trim() && !finish.isPending) finish.mutate(undefined, { onSuccess: () => (setAddress(""), onSignedIn?.()) });
  };
  return (
    <>
      {!signIn && <Text size="sm">ChatGPT opens in a new tab. {EXPECTED}</Text>}
      <Group gap="xs">
        {offers.map(({ label, account }, i) => (
          <Button
            key={account}
            variant={i || signIn ? "default" : "filled"}
            loading={start.isPending && start.variables === account}
            disabled={start.isPending}
            onClick={() => begin(account)}
          >
            {label}
          </Button>
        ))}
      </Group>
      {signIn && (
        <Stack gap="xs" w="100%">
          <Text size="sm">
            <Anchor href={signIn.url} target="_blank" rel="noreferrer" inherit>Go on in ChatGPT</Anchor> if its tab is not open. {EXPECTED}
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
  );
}

/** Adds a model on a ChatGPT subscription, by signing in to its account. `accounts` are those that were signed out before. */
export function AddSubscription({ accounts, ...signIn }: Omit<SignInProps, "offers"> & { accounts: ChatGPTAccount[] }) {
  const known: SignInProps["offers"] = accounts.map(({ id, email }) => ({ label: `Continue ${email ? `as ${email}` : `with a saved account (****${id.slice(-4)})`}`, account: id }));
  return (
    <Stack gap="sm" align="flex-start" w="100%">
      <Text size="sm">Sign in with the ChatGPT account whose subscription is to pay for the agent.</Text>
      <SignIn offers={[...known, { label: known.length ? "Use another account" : "Continue with ChatGPT", account: null }]} {...signIn} />
      <Text size="xs" c="dimmed">
        Every run is paid from the subscription of the person who signed in, together with their own use of ChatGPT and Codex. OpenAI's terms do not allow making an account available to others, so this suits a slaim that you use alone. For a team, use an API key.
      </Text>
    </Stack>
  );
}

/** The ChatGPT account of a model in the list. `alsoAt` is the place of an earlier model with the same email, if there is one. */
export function Subscription({ account, alsoAt, ...signIn }: Omit<SignInProps, "offers"> & { account: ChatGPTAccount; alsoAt: number | null }) {
  const { id, state, email, since, restsUntil, restReason } = account;
  return (
    <Stack gap="sm" align="flex-start" w="100%">
      {state === "connected" ? (
        <>
          <Group gap="xs">
            <StateChip state="connected" />
            <Text size="sm">Signed in to ChatGPT{email && <> as <b>{email}</b></>}, {when(since)}</Text>
          </Group>
          {alsoAt && <Text size="sm" c="dimmed">Model {alsoAt} is signed in with this email too. If both are in the same ChatGPT workspace, they share one usage limit.</Text>}
          {restsUntil && (
            <Notice tone="warning" title="The subscription cannot be used at the moment">
              {restReason} slaim leaves it alone until {when(restsUntil)}; Test connection asks again now.
            </Notice>
          )}
          <Button component="a" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" variant="default" rightSection={<IconExternalLink size={16} />}>Manage usage</Button>
        </>
      ) : (
        <>
          <Notice tone="bad" title="Sign in again">OpenAI has ended the session{email && ` of ${email}`}. Until somebody signs in again, this subscription cannot be used.</Notice>
          <SignIn offers={[{ label: "Sign in again", account: id }]} {...signIn} />
        </>
      )}
    </Stack>
  );
}

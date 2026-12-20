import { localStorageColorSchemeManager, MantineProvider, Modal } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import type { ReactNode } from "react";
import { cssVariables, theme } from "./theme.ts";

/** Where the color scheme choice is stored. index.html reads the same key before the app loads. */
export const COLOR_SCHEME_KEY = "slaim-color-scheme";

const colorSchemeManager = localStorageColorSchemeManager({ key: COLOR_SCHEME_KEY });

/**
 * Theme, confirm modals and notifications. Dialogs with a `stackId` form a
 * stack: only the top one shows and takes Escape, so a question asked from
 * within a dialog comes before it. Data fetching is set up per login, in App.tsx.
 */
export const Providers = ({ children, env }: { children: ReactNode; /** "test" turns Mantine's transitions off. */ env?: "default" | "test" }) => (
  <MantineProvider env={env} theme={theme} cssVariablesResolver={cssVariables} defaultColorScheme="auto" colorSchemeManager={colorSchemeManager}>
    <Modal.Stack>
      <ModalsProvider modalProps={{ stackId: "question" }}>
        <Notifications position="top-right" />
        {children}
      </ModalsProvider>
    </Modal.Stack>
  </MantineProvider>
);

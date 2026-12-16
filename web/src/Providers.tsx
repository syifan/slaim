import { localStorageColorSchemeManager, MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import type { ReactNode } from "react";
import { cssVariables, theme } from "./theme.ts";

/** Where the color scheme choice is stored. index.html reads the same key before the app loads. */
export const COLOR_SCHEME_KEY = "slaim-color-scheme";

const colorSchemeManager = localStorageColorSchemeManager({ key: COLOR_SCHEME_KEY });

/** Theme, confirm modals and notifications. Data fetching is set up per login, in App.tsx. */
export const Providers = ({ children, env }: { children: ReactNode; /** "test" turns Mantine's transitions off. */ env?: "default" | "test" }) => (
  <MantineProvider env={env} theme={theme} cssVariablesResolver={cssVariables} defaultColorScheme="auto" colorSchemeManager={colorSchemeManager}>
    <ModalsProvider>
      <Notifications position="top-right" />
      {children}
    </ModalsProvider>
  </MantineProvider>
);

import { ActionIcon, Burger, Drawer, Group, Menu, Stack, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconLogout, IconUser } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { POLL, useApiQuery } from "./api/hooks.ts";
import type { ClusterSummary, User } from "./api/types.ts";
import { ColorSchemeMenu, HuscarlLockup } from "./components/brand.tsx";
import { GoTo } from "./components/GoTo.tsx";
import { UserColors, userSlots, type UserSlots } from "./components/marks.tsx";

const NAV = [
  { href: "/", label: "Cluster" },
  { href: "/jobs", label: "Jobs" },
  { href: "/machines", label: "Machines" },
  { href: "/agent", label: "Policy agent" },
  { href: "/docs", label: "Docs" },
  { href: "/admin", label: "Admin", adminOnly: true },
];

const isActive = (href: string, location: string) => (href === "/" ? location === "/" : location === href || location.startsWith(`${href}/`));

function Nav({ me, className, onNavigate }: { me: User; className: string; onNavigate?: () => void }) {
  const [location] = useLocation();
  return (
    <nav className={className} aria-label="Pages">
      {NAV.filter((item) => !item.adminOnly || me.isAdmin).map(({ href, label }) => (
        <Link key={href} href={href} aria-current={isActive(href, location) ? "page" : undefined} onClick={onNavigate}>{label}</Link>
      ))}
    </nav>
  );
}

/**
 * The colors of users, the same on every page: for those who use the most
 * cores now, as on the Cluster page. Only the pages that show users keep them
 * up to date; they are held here so that they last from page to page.
 */
function useUserColors(): UserSlots {
  const [location] = useLocation();
  const showsUsers = isActive("/", location) || isActive("/jobs", location);
  const summary = useApiQuery<ClusterSummary>("/api/cluster/summary", { poll: POLL.slow, enabled: showsUsers });
  const users = summary.data?.users;
  const [assigned, setAssigned] = useState<{ users: typeof users; slots: UserSlots }>({ users: undefined, slots: new Map() });
  if (users && users !== assigned.users) setAssigned({ users, slots: userSlots(assigned.slots, users.map((u) => u.user)) });
  return assigned.slots;
}

/** The frame around every page: a bar with the pages, the Go to box and the account; a drawer on small screens. */
export function Shell({ me, onLogout, children }: { me: User; onLogout: () => void; children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure(false);
  const colors = useUserColors();
  return (
    <UserColors value={colors}>
      <header className="topbar">
        <Burger opened={opened} onClick={toggle} hiddenFrom="md" size="sm" aria-label="Menu" />
        <Link href="/" className="wordmark">slaim</Link>
        <Group visibleFrom="md" gap={0}>
          <Nav me={me} className="topnav" />
        </Group>
        <Group gap="xs" wrap="nowrap" ml="auto">
          <Group visibleFrom="sm"><GoTo /></Group>
          <ColorSchemeMenu />
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <ActionIcon variant="default" size="lg" aria-label="Account menu">
                <IconUser size={18} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>{me.login}{me.isAdmin ? " (admin)" : ""}</Menu.Label>
              <Menu.Item component={Link} href="/account" leftSection={<IconUser size={16} />}>Account and tokens</Menu.Item>
              <Menu.Item leftSection={<IconLogout size={16} />} onClick={onLogout}>Log out</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </header>
      <Drawer opened={opened} onClose={close} size="xs" title="slaim">
        <Stack gap="md">
          <GoTo onDone={close} />
          <Nav me={me} className="drawer-nav" onNavigate={close} />
        </Stack>
      </Drawer>
      <main className="page">{children}</main>
      <footer className="footer">
        <Text size="xs" c="dimmed">A project of</Text>
        <HuscarlLockup height={16} />
      </footer>
    </UserColors>
  );
}

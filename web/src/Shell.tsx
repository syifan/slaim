import { ActionIcon, AppShell, Box, Burger, Group, Menu, NavLink, ScrollArea, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconBook, IconCpu, IconLayoutDashboard, IconListDetails, IconLogout, IconRobot, IconSettings, IconUser } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { Link, useLocation } from "wouter";
import type { User } from "./api/types.ts";
import { ColorSchemeMenu, HuscarlLockup } from "./components/brand.tsx";

const NAV = [
  { href: "/", label: "Overview", icon: IconLayoutDashboard },
  { href: "/jobs", label: "Jobs", icon: IconListDetails },
  { href: "/machines", label: "Machines", icon: IconCpu },
  { href: "/agent", label: "Policy agent", icon: IconRobot },
  { href: "/docs", label: "Docs", icon: IconBook },
  { href: "/admin", label: "Admin", icon: IconSettings, adminOnly: true },
];

const isActive = (href: string, location: string) => (href === "/" ? location === "/" : location === href || location.startsWith(`${href}/`));

/** The frame around every page: header, and a sidebar that becomes a drawer on small screens. */
export function Shell({ me, onLogout, children }: { me: User; onLogout: () => void; children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure(false);
  const [location] = useLocation();
  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 220, breakpoint: "sm", collapsed: { mobile: !opened } }} padding={{ base: "sm", sm: "lg" }}>
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Link href="/" className="wordmark" onClick={close}>slaim</Link>
          </Group>
          <Group gap="xs" wrap="nowrap">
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
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="sm">
        <AppShell.Section grow component={ScrollArea}>
          {NAV.filter((item) => !item.adminOnly || me.isAdmin).map(({ href, label, icon: Icon }) => (
            <NavLink
              key={href}
              component={Link}
              href={href}
              label={label}
              leftSection={<Icon size={18} stroke={1.6} />}
              active={isActive(href, location)}
              onClick={close}
              py="sm"
            />
          ))}
        </AppShell.Section>
        <AppShell.Section>
          <Box p="sm">
            <Text size="xs" c="dimmed" mb={8}>A project of</Text>
            <HuscarlLockup />
          </Box>
        </AppShell.Section>
      </AppShell.Navbar>

      <AppShell.Main>
        <Box maw={1280} mx="auto">{children}</Box>
      </AppShell.Main>
    </AppShell>
  );
}

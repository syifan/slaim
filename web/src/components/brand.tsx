import { ActionIcon, Anchor, Image, Menu } from "@mantine/core";
import { useComputedColorScheme, useMantineColorScheme, type MantineColorScheme } from "@mantine/core";
import { IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-react";
import lockupDark from "../assets/huscarl_lockup_dark.svg";
import lockupLight from "../assets/huscarl_lockup_light.svg";

/** The lab's lockup, in the brand's color for the current theme. The files are used as they are. */
export function HuscarlLockup({ height = 20 }: { height?: number }) {
  // Only the file for the current theme is loaded.
  const scheme = useComputedColorScheme("light");
  return (
    <Anchor href="https://huscarl.studio" target="_blank" rel="noreferrer" display="inline-block" lh={0}>
      <Image src={scheme === "dark" ? lockupDark : lockupLight} alt="HUSCARL" h={height} w="auto" />
    </Anchor>
  );
}

const SCHEMES: { value: MantineColorScheme; label: string; icon: typeof IconSun }[] = [
  { value: "light", label: "Light", icon: IconSun },
  { value: "dark", label: "Dark", icon: IconMoon },
  { value: "auto", label: "Auto", icon: IconDeviceDesktop },
];

/** Light, dark, or whatever the system says. Mantine keeps the choice in localStorage. */
export function ColorSchemeMenu() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const Current = SCHEMES.find((s) => s.value === colorScheme)?.icon ?? IconDeviceDesktop;
  return (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon variant="default" size="lg" aria-label="Color scheme">
          <Current size={18} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Color scheme</Menu.Label>
        {SCHEMES.map(({ value, label, icon: Icon }) => (
          <Menu.Item key={value} leftSection={<Icon size={16} />} onClick={() => setColorScheme(value)} aria-current={value === colorScheme}>
            {label}{value === "auto" ? " (system)" : ""}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

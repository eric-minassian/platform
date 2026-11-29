/** Light, dark or the device's setting, from the console's menu. */
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from '@ericminassian/platform-control-plane/ui/menu.tsx';
import { usePreference } from '@ui-sdk/react/preferences';
import { Monitor, Moon, Sun } from 'lucide-react';
import { colorScheme } from '../../lib/color-scheme.ts';

export default function ThemeMenu() {
  const scheme = usePreference(colorScheme);
  const Icon = scheme.value === 'dark' ? Moon : scheme.value === 'light' ? Sun : Monitor;
  return (
    <Menu>
      <MenuTrigger
        aria-label="Color scheme"
        className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors outline-hidden hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid data-open:bg-muted"
      >
        <Icon aria-hidden className="size-4" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end">
        <MenuGroup>
          <MenuGroupLabel>Theme</MenuGroupLabel>
          <MenuRadioGroup name="theme" value={scheme.value} onValueChange={(next) => colorScheme.set(next)}>
            <MenuRadioItem value="system">System</MenuRadioItem>
            <MenuRadioItem value="light">Light</MenuRadioItem>
            <MenuRadioItem value="dark">Dark</MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}

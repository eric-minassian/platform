import { RegistryContext } from '@effect/atom-react';
import { RouterProvider } from '@tanstack/react-router';
import { Preferences } from '@ui-sdk/react/preferences';
import { StrictMode, useContext, useMemo } from 'react';
import { Overlays } from './components/ui/overlays.tsx';
import { colorScheme } from './lib/color-scheme.ts';
import { PrefsProvider } from './lib/prefs.tsx';
import type { ConsoleRouter } from './router.tsx';

/** The console: the color scheme, per-viewer preferences, the pages, and toasts and confirmations. */
export function App({ router }: { router: ConsoleRouter }) {
  // Route loaders start their pages' reads in the registry the pages read through.
  const registry = useContext(RegistryContext);
  const context = useMemo(() => ({ registry }), [registry]);
  return (
    <StrictMode>
      <Preferences preferences={[colorScheme]}>
        <PrefsProvider>
          <RouterProvider router={router} context={context} />
          <Overlays />
        </PrefsProvider>
      </Preferences>
    </StrictMode>
  );
}

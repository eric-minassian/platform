import { RegistryProvider } from '@effect/atom-react';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import { App } from '../app.tsx';
import { createConsoleRouter } from '../router.tsx';

/**
 * Renders the whole console at `path` and waits for the page's heading. Each render gets an atom
 * registry of its own, like a page load: the console's is a module's, which every test of a
 * worker shares, so its cached reads would otherwise outlive the demo state they came from. The
 * options are the default registry's.
 */
export async function renderConsole(path: string, heading: string | RegExp) {
  const router = createConsoleRouter(createMemoryHistory({ initialEntries: [path] }));
  const view = render(
    <RegistryProvider defaultIdleTTL={400}>
      <App router={router} />
    </RegistryProvider>,
  );
  await act(() => router.load());
  await screen.findByRole('heading', { level: 1, name: heading }, { timeout: 10_000 });
  return { ...view, router };
}

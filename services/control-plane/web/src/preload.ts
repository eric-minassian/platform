/**
 * The console's first script (`index.html`), which runs before the console's own code has arrived:
 * it starts the code and the stylesheets of the page the URL names alongside it. Left to the page's
 * lazy component, they were asked for only once the console's had run and drawn the shell, which then
 * stood over an empty panel until they came; now the page draws its own skeleton with the shell. The
 * shell's own code starts here too, on every address but the sign-in page's, which has no use for it.
 */
import { PAGE_CODE } from './pages/code.ts';
import { SHELL_CODE } from './shell/code.ts';

/** A route's path as a pattern for one URL path: `:app` is one segment. Catch-alls (`*`) aren't pages worth starting early. */
const matches = (path: string, pathname: string) =>
  !path.includes('*') && new RegExp(`^${path.replace(/:[^/]+/g, '[^/]+')}/?$`).test(pathname);

const page = Object.values(PAGE_CODE).find(({ path }) => matches(path, location.pathname));
// A failed load is reported by what shows it: its lazy component loads the code again.
const start = (load: () => Promise<unknown>) => void load().catch(() => undefined);
if (page !== PAGE_CODE.Login) {
  // Before the page's, so its stylesheet comes before the page's, as it does on every later page.
  start(SHELL_CODE.SignedIn);
  // With it, so ⌘K has its field at once: what's typed after it would go nowhere while the code came.
  start(SHELL_CODE.CommandPalette);
}
if (page !== undefined) start(page.load);

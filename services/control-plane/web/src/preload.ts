/**
 * The console's first script (`index.html`), which runs before the console's own code has arrived:
 * it starts the code of the page the URL names alongside it. Left to the page's lazy component, that
 * code was asked for only once the console's had run and drawn the shell, which then stood over an
 * empty panel until it came; now the page draws its own skeleton with the shell.
 */
import { PAGE_CODE } from './pages/code.ts';

/** A route's path as a pattern for one URL path: `:app` is one segment. Catch-alls (`*`) aren't pages worth starting early. */
const matches = (path: string, pathname: string) =>
  !path.includes('*') && new RegExp(`^${path.replace(/:[^/]+/g, '[^/]+')}/?$`).test(pathname);

const page = Object.values(PAGE_CODE).find(({ path }) => matches(path, location.pathname));
// A failed load is the page's to report: its lazy component loads the code again when it's shown, and says so.
page?.load().catch(() => undefined);

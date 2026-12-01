/**
 * The demo API's access: who may open each app's stages. Policies change in
 * memory, decided by the real API's rules (`PUT /v1/apps/:app/access`): only
 * platform members go on `members`, lists lose their duplicates, addresses
 * are lowercased, and the platform's own app keeps its own sign-in.
 */
import { type AppAccess, platformNames, type SetAppAccessRequest } from '@ericminassian/platform-core';
import { type ApiError, BadRequest, Forbidden } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { DEMO_PLATFORM } from './orgs.ts';

/**
 * Policies as the demo starts: notes is for its writing group and a few
 * readers beside them; atlas keeps its previews to its org. The other apps
 * have never set one (`OPEN_ACCESS`).
 */
const initialAccess = (): ReadonlyArray<readonly [string, AppAccess]> => [
  ['atlas', { protect: 'previews', members: [], emails: [] }],
  ['notes', { protect: 'all', members: ['jo-marsh'], emails: ['lena@example.net', '@example.org'] }],
];

const policies = new Map<string, AppAccess>();

/** Every app's access as the demo starts. */
export function resetAccess(): void {
  policies.clear();
  for (const [app, access] of initialAccess()) policies.set(app, access);
}
resetAccess();

/** An app's access, once one was set (absent: `OPEN_ACCESS`). */
export const accessOf = (app: string): AppAccess | undefined => policies.get(app);

/**
 * Replaces an app's access once `visible` finds the caller manages it (the
 * platform's own app is refused first): members by their platform spelling,
 * each once; addresses lowercased, each once.
 */
export const setAccess = (
  app: string,
  payload: SetAppAccessRequest,
  visible: Effect.Effect<unknown, ApiError>,
): Effect.Effect<AppAccess, ApiError> =>
  Effect.gen(function* () {
    if (app === platformNames.controlPlaneApp)
      return yield* new Forbidden({
        code: 'console',
        message: `${app} is the console, where viewers of protected stages sign in: it stays open`,
      });
    yield* visible;
    const members: string[] = [];
    for (const login of payload.members) {
      const member = DEMO_PLATFORM.members.find((m) => m.github.toLowerCase() === login.toLowerCase());
      if (!member)
        return yield* new BadRequest({
          code: 'not_a_platform_member',
          message: `${login} isn't a platform member`,
        });
      if (!members.includes(member.github)) members.push(member.github);
    }
    const emails = [...new Set(payload.emails.map((e) => e.trim().toLowerCase()))];
    const access: AppAccess = { protect: payload.protect, members, emails };
    policies.set(app, access);
    return access;
  });

import { isDeepStrictEqual } from 'node:util';
import {
  AssociateManagedLoginBrandingCommand,
  type AssetType,
  CreateManagedLoginBrandingCommand,
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
  DeleteManagedLoginBrandingCommand,
  DeleteUserPoolClientCommand,
  DescribeManagedLoginBrandingByClientCommand,
  DescribeManagedLoginBrandingCommand,
  type ExplicitAuthFlowsType,
  ListManagedLoginBrandingAssociationsCommand,
  ListManagedLoginBrandingsCommand,
  ListUserPoolClientsCommand,
  ListUserPoolsCommand,
  type ManagedLoginBrandingsDescriptionType,
  type ManagedLoginBrandingType,
  SetUserPoolMfaConfigCommand,
  UpdateUserPoolClientCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { authScopes, CLIENT_WRITE_ATTRIBUTES } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { Aws, send } from '../aws.ts';
import { type AwsError, ignoreNotFound } from '../errors.ts';
import type { LoginBranding } from '../login-branding.ts';
import { backoff } from '../util.ts';

/**
 * Shared user pool for app end users: email sign-in, self sign-up, Essentials
 * tier (managed login), and an authenticator app as an optional second step,
 * as the foundation's pool. `plat dev`'s, in the emulator: in AWS the
 * foundation stack owns the pool.
 */
export const ensureUserPool = Effect.fn('ensureUserPool')(function* (spec: {
  name: string;
  tags?: Record<string, string>;
}) {
  let id: string | undefined;
  let NextToken: string | undefined;
  do {
    const res = yield* send('cognito', new ListUserPoolsCommand({ MaxResults: 60, NextToken }));
    id = (res.UserPools ?? []).find((p) => p.Name === spec.name)?.Id;
    NextToken = id ? undefined : res.NextToken;
  } while (NextToken);
  id ??= yield* createUserPool(spec);
  // Every run: a long-lived emulator (PLAT_EMULATOR_ENDPOINT) may hold a pool from before.
  yield* send(
    'cognito',
    new SetUserPoolMfaConfigCommand({
      UserPoolId: id,
      MfaConfiguration: 'OPTIONAL',
      SoftwareTokenMfaConfiguration: { Enabled: true },
    }),
  );
  return id;
});

const createUserPool = Effect.fnUntraced(
  function* (spec: { name: string; tags?: Record<string, string> }) {
    const { target } = yield* Aws;
    const res = yield* send(
      'cognito',
      new CreateUserPoolCommand({
        PoolName: spec.name,
        UsernameAttributes: ['email'],
        AutoVerifiedAttributes: ['email'],
        UsernameConfiguration: { CaseSensitive: false },
        AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
        AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }] },
        Policies: {
          PasswordPolicy: {
            MinimumLength: 10,
            RequireLowercase: false,
            RequireUppercase: false,
            RequireNumbers: false,
            RequireSymbols: false,
          },
        },
        UserPoolTier: target === 'aws' ? 'ESSENTIALS' : undefined,
        DeletionProtection: target === 'aws' ? 'ACTIVE' : 'INACTIVE',
        UserPoolTags: spec.tags,
      }),
    );
    yield* Effect.logInfo('created user pool');
    return res.UserPool!.Id!;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `user-pool ${spec.name}` }),
);

export interface UserPoolClientSpec {
  userPoolId: string;
  name: string;
  /** Where managed login returns after sign-in and sign-out (AWS only), the app's native callbacks too. */
  callbackUrls: string[];
  logoutUrls: string[];
  /** `auth.account`: the client may issue `ACCOUNT_SCOPE` (AWS only). */
  account: boolean;
}

export const findUserPoolClient = Effect.fn('findUserPoolClient')(function* (
  userPoolId: string,
  name: string,
) {
  let NextToken: string | undefined;
  do {
    const res = yield* ignoreNotFound(
      send('cognito', new ListUserPoolClientsCommand({ UserPoolId: userPoolId, MaxResults: 60, NextToken })),
    );
    if (!res) return undefined;
    const found = (res.UserPoolClients ?? []).find((c) => c.ClientName === name);
    if (found?.ClientId) return found.ClientId;
    NextToken = res.NextToken;
  } while (NextToken);
  return undefined;
});

/**
 * Public app client (no secret). On AWS it signs in through managed login
 * (authorization code + PKCE), which needs `ALLOW_USER_AUTH` to offer
 * passkeys. The emulator has no managed login, and `plat dev`'s own sign-in
 * page uses password flows instead, so its client has no OAuth settings. It
 * couldn't have them anyway: like Cognito, the emulator (1.0.610 at least)
 * refuses http callback URLs other than localhost's, and a local app is on
 * `http://<app>.localhost`.
 *
 * Only an `auth.account` client may issue `ACCOUNT_SCOPE` through managed
 * login: the pool is shared, so a token with it acts on the user's account
 * everywhere. `ALLOW_USER_AUTH` also lets the API's own sign-in issue it on
 * any client, with the user's password or passkey (core's `ACCOUNT_SCOPE`
 * says what bounds that). No client may write `email`.
 */
export const ensureUserPoolClient = Effect.fn('ensureUserPoolClient')(
  function* (spec: UserPoolClientSpec) {
    const { target } = yield* Aws;
    const flows: ExplicitAuthFlowsType[] = ['ALLOW_REFRESH_TOKEN_AUTH'];
    if (target === 'aws') flows.push('ALLOW_USER_AUTH');
    else flows.push('ALLOW_USER_PASSWORD_AUTH', 'ALLOW_ADMIN_USER_PASSWORD_AUTH');
    const config = {
      UserPoolId: spec.userPoolId,
      ClientName: spec.name,
      ExplicitAuthFlows: flows,
      WriteAttributes: [...CLIENT_WRITE_ATTRIBUTES],
      ...(target === 'aws'
        ? {
            AllowedOAuthFlows: ['code' as const],
            AllowedOAuthScopes: authScopes(spec.account),
            AllowedOAuthFlowsUserPoolClient: true,
            CallbackURLs: spec.callbackUrls,
            LogoutURLs: spec.logoutUrls,
          }
        : {}),
      SupportedIdentityProviders: ['COGNITO'],
      PreventUserExistenceErrors: 'ENABLED' as const,
      EnableTokenRevocation: true,
      AccessTokenValidity: 60,
      IdTokenValidity: 60,
      RefreshTokenValidity: 30,
      TokenValidityUnits: {
        AccessToken: 'minutes' as const,
        IdToken: 'minutes' as const,
        RefreshToken: 'days' as const,
      },
    };
    const existing = yield* findUserPoolClient(spec.userPoolId, spec.name);
    if (existing) {
      yield* send('cognito', new UpdateUserPoolClientCommand({ ...config, ClientId: existing }));
      return existing;
    }
    const res = yield* send('cognito', new CreateUserPoolClientCommand({ ...config, GenerateSecret: false }));
    const clientId = res.UserPoolClient!.ClientId!;
    yield* Effect.logInfo('created app client');
    return clientId;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `user-pool-client ${spec.name}` }),
);

// --------------------------------------------------------------- managed login's style

/** Whether `style` is `branding` exactly: Cognito stores what it's sent. */
function shows(style: ManagedLoginBrandingType | undefined, branding: LoginBranding): boolean {
  const key = (a: AssetType) => `${a.Category}/${a.ColorMode}`;
  const wanted = new Map(branding.assets.map((a) => [key(a), a]));
  const stored = style?.Assets ?? [];
  return (
    style !== undefined &&
    !style.UseCognitoProvidedValues &&
    stored.length === wanted.size &&
    stored.every((a) => {
      const w = wanted.get(key(a));
      return (
        w !== undefined &&
        w.Extension === a.Extension &&
        a.Bytes !== undefined &&
        Buffer.from(w.Bytes).equals(a.Bytes)
      );
    }) &&
    isDeepStrictEqual(style.Settings, branding.settings)
  );
}

/** The pool's styles, oldest first, by whether they show `branding`. */
const loginStyles = Effect.fnUntraced(function* (userPoolId: string, branding: LoginBranding) {
  const listed: ManagedLoginBrandingsDescriptionType[] = [];
  let NextToken: string | undefined;
  do {
    const res = yield* send(
      'cognito',
      new ListManagedLoginBrandingsCommand({ UserPoolId: userPoolId, MaxResults: 60, NextToken }),
    );
    listed.push(...(res.ManagedLoginBrandings ?? []));
    NextToken = res.NextToken;
  } while (NextToken);
  const current: string[] = [];
  const outdated: string[] = [];
  const created = (s: ManagedLoginBrandingsDescriptionType) => s.CreationDate?.getTime() ?? 0;
  for (const { ManagedLoginBrandingId: id } of listed.toSorted((a, b) => created(a) - created(b))) {
    if (!id) continue;
    // The list leaves out what a style looks like.
    const res = yield* ignoreNotFound(
      send(
        'cognito',
        new DescribeManagedLoginBrandingCommand({ UserPoolId: userPoolId, ManagedLoginBrandingId: id }),
      ),
    );
    if (res) (shows(res.ManagedLoginBranding, branding) ? current : outdated).push(id);
  }
  return { current, outdated };
});

/** A style is on as many clients as it can be: "already associated with the maximum of 100 clients". */
const isStyleFull = (e: AwsError) =>
  e.code === 'InvalidParameterException' && /maximum of \d+ clients/.test(e.message);

/**
 * Cognito changes a style's clients one request at a time and refuses the
 * others, which the SDK doesn't retry: stages deploying at once share one.
 */
const STYLE_BUSY = {
  while: (e: AwsError) => e.code === 'ConcurrentModificationException',
  schedule: backoff({ attempts: 20, delay: '300 millis', maxDelay: '3 seconds' }),
};

/**
 * Puts a client on the first of the styles `current` with room, or on a new
 * one, which `current` then has too. A client keeps the style it has until
 * the moment it's on the other.
 */
const assignLoginStyle = Effect.fnUntraced(function* (spec: {
  userPoolId: string;
  clientId: string;
  branding: LoginBranding;
  current: string[];
}) {
  const { userPoolId, clientId, branding, current } = spec;
  const assign = (id: string) =>
    send(
      'cognito',
      new AssociateManagedLoginBrandingCommand({
        UserPoolId: userPoolId,
        ClientId: clientId,
        ManagedLoginBrandingId: id,
      }),
    ).pipe(Effect.retry(STYLE_BUSY));
  while (current[0]) {
    const assigned = yield* assign(current[0]).pipe(
      Effect.as(true),
      Effect.catchIf(isStyleFull, () => Effect.succeed(false)),
    );
    if (assigned) return;
    current.shift();
  }
  const res = yield* send(
    'cognito',
    new CreateManagedLoginBrandingCommand({
      UserPoolId: userPoolId,
      ManagedLoginBrandingName: 'platform',
      UseCognitoProvidedValues: false,
      Settings: branding.settings,
      Assets: branding.assets,
    }),
  );
  const id = res.ManagedLoginBranding!.ManagedLoginBrandingId!;
  yield* Effect.logInfo('created a managed login style');
  current.unshift(id);
  yield* assign(id);
});

/**
 * Has a client's managed login pages show `branding`, on every deploy. Managed
 * login (v2) renders a client's pages only once it has a style: until then
 * they answer "Login pages unavailable". AWS only: the emulator has no managed
 * login (and mis-serializes these responses).
 *
 * Every client shares the platform's style. A pool holds 20, a quota AWS
 * doesn't raise, and each can be on 100 clients; a full one gets a twin. A
 * client already showing `branding` costs one read. The pages pick a style up
 * a minute or two later.
 */
export const ensureLoginStyle = Effect.fn('ensureLoginStyle')(
  function* (spec: { userPoolId: string; clientId: string; name: string; branding: LoginBranding }) {
    const { userPoolId, clientId, branding } = spec;
    const res = yield* ignoreNotFound(
      send(
        'cognito',
        new DescribeManagedLoginBrandingByClientCommand({ UserPoolId: userPoolId, ClientId: clientId }),
      ),
    );
    if (shows(res?.ManagedLoginBranding, branding)) return;
    const { current } = yield* loginStyles(userPoolId, branding);
    yield* assignLoginStyle({ userPoolId, clientId, branding, current });
    yield* Effect.logInfo('styled managed login');
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `user-pool-client ${spec.name}` }),
);

/**
 * Moves every client in the pool that shows anything else to `branding`, and
 * deletes the styles that leaves unused, whatever made them: the pool's styles
 * are the platform's alone. Answers how many of each.
 */
export const convergeLoginStyles = Effect.fn('convergeLoginStyles')(function* (
  userPoolId: string,
  branding: LoginBranding,
) {
  const { current, outdated } = yield* loginStyles(userPoolId, branding);
  let moved = 0;
  for (const id of outdated) {
    const style = { UserPoolId: userPoolId, ManagedLoginBrandingId: id };
    // All of them before the first moves, which would shift the pages.
    const clients: string[] = [];
    let NextToken: string | undefined;
    do {
      const res = yield* send(
        'cognito',
        new ListManagedLoginBrandingAssociationsCommand({ ...style, MaxResults: 60, NextToken }),
      );
      for (const a of res.ManagedLoginBrandingAssociations ?? []) if (a.ClientId) clients.push(a.ClientId);
      NextToken = res.NextToken;
    } while (NextToken);
    // A client whose stage was destroyed meanwhile has nothing to move.
    for (const clientId of clients)
      yield* ignoreNotFound(assignLoginStyle({ userPoolId, clientId, branding, current }));
    moved += clients.length;
    yield* ignoreNotFound(send('cognito', new DeleteManagedLoginBrandingCommand(style)));
  }
  return { moved, deleted: outdated.length };
});

/** Deletes a client. The managed login style it showed stays in the pool, for the clients sharing it. */
export const deleteUserPoolClient = Effect.fn('deleteUserPoolClient')(
  function* (userPoolId: string, name: string) {
    const id = yield* findUserPoolClient(userPoolId, name);
    if (!id) return false;
    yield* ignoreNotFound(
      send('cognito', new DeleteUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: id })),
    );
    yield* Effect.logInfo('deleted app client');
    return true;
  },
  (effect, _userPoolId, name) => Effect.annotateLogs(effect, { resource: `user-pool-client ${name}` }),
);

import { isDeepStrictEqual } from 'node:util';
import {
  type AssetType,
  CreateManagedLoginBrandingCommand,
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
  DeleteManagedLoginBrandingCommand,
  DeleteUserPoolClientCommand,
  DescribeManagedLoginBrandingByClientCommand,
  type ExplicitAuthFlowsType,
  ListUserPoolClientsCommand,
  ListUserPoolsCommand,
  SetUserPoolMfaConfigCommand,
  UpdateManagedLoginBrandingCommand,
  UpdateUserPoolClientCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { authScopes, CLIENT_WRITE_ATTRIBUTES } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { Aws, send } from '../aws.ts';
import { DeployRejected, ignoreNotFound } from '../errors.ts';
import type { LoginBranding } from '../login-branding.ts';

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

const findLoginBranding = Effect.fnUntraced(function* (userPoolId: string, clientId: string) {
  const res = yield* ignoreNotFound(
    send(
      'cognito',
      new DescribeManagedLoginBrandingByClientCommand({ UserPoolId: userPoolId, ClientId: clientId }),
    ),
  );
  return res?.ManagedLoginBranding;
});

/**
 * Gives a client's managed login pages `branding`, on every deploy, so a
 * changed style reaches clients made before it. Managed login (v2) renders a
 * client's pages only once it has a style. AWS only: the emulator has no
 * managed login (and mis-serializes these responses).
 *
 * Cognito stores exactly what it's sent, so an unchanged style costs one read.
 * An update replaces the settings but merges the assets: an asset the new
 * style no longer has can only go with the style, so then it's recreated.
 * Either way the pages pick it up a minute or two later.
 *
 * A pool holds 20 styles, a quota AWS doesn't raise. Without one a client's
 * sign-in page answers "Login pages unavailable", so a full pool refuses the
 * deploy unless the style is `optional`: then it's a warning, and the next
 * deploy tries again.
 */
export const ensureLoginBranding = Effect.fn('ensureLoginBranding')(
  function* (spec: {
    userPoolId: string;
    clientId: string;
    name: string;
    branding: LoginBranding;
    optional: boolean;
  }) {
    const { userPoolId, clientId, branding, optional } = spec;
    const current = yield* findLoginBranding(userPoolId, clientId);
    const style = {
      UserPoolId: userPoolId,
      UseCognitoProvidedValues: false,
      Settings: branding.settings,
      Assets: branding.assets,
    };
    /** Answers whether the client got its style. */
    const create = send(
      'cognito',
      new CreateManagedLoginBrandingCommand({ ...style, ClientId: clientId }),
    ).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e) => e.code === 'LimitExceededException',
        (e) => {
          const message =
            "The stage's sign-in page can't open: it needs a managed login style, and the platform's user " +
            'pool has the 20 Cognito allows, one for every stage with `auth` (preview stages too). Destroy ' +
            'unused previews, then deploy again.';
          return optional
            ? Effect.as(Effect.logWarning(message), false)
            : Effect.fail(new DeployRejected({ message, cause: e }));
        },
      ),
    );
    if (!current?.ManagedLoginBrandingId) {
      if (yield* create) yield* Effect.logInfo('styled managed login');
      return;
    }
    const key = (a: AssetType) => `${a.Category}/${a.ColorMode}`;
    const wanted = new Map(branding.assets.map((a) => [key(a), a]));
    const stored = current.Assets ?? [];
    const sameAssets =
      stored.length === wanted.size &&
      stored.every((a) => {
        const w = wanted.get(key(a));
        return (
          w !== undefined &&
          w.Extension === a.Extension &&
          a.Bytes !== undefined &&
          Buffer.from(w.Bytes).equals(a.Bytes)
        );
      });
    if (
      !current.UseCognitoProvidedValues &&
      sameAssets &&
      isDeepStrictEqual(current.Settings, branding.settings)
    )
      return;
    if (stored.some((a) => !wanted.has(key(a)))) {
      yield* send(
        'cognito',
        new DeleteManagedLoginBrandingCommand({
          UserPoolId: userPoolId,
          ManagedLoginBrandingId: current.ManagedLoginBrandingId,
        }),
      );
      if (!(yield* create)) return;
    } else {
      yield* send(
        'cognito',
        new UpdateManagedLoginBrandingCommand({
          ...style,
          ManagedLoginBrandingId: current.ManagedLoginBrandingId,
        }),
      );
    }
    yield* Effect.logInfo('restyled managed login');
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `user-pool-client ${spec.name}` }),
);

/**
 * Deletes a client, its managed login style first. Cognito keeps a deleted
 * client's style, which still counts toward the pool's 20, and styles are
 * found only by client: no call lists a pool's. So a style that can't be
 * deleted fails this with the client still there, for the next try to find
 * the style by.
 */
export const deleteUserPoolClient = Effect.fn('deleteUserPoolClient')(
  function* (userPoolId: string, name: string) {
    const { target } = yield* Aws;
    const id = yield* findUserPoolClient(userPoolId, name);
    if (!id) return false;
    // AWS only, as ensureLoginBranding.
    const style = target === 'aws' ? yield* findLoginBranding(userPoolId, id) : undefined;
    if (style?.ManagedLoginBrandingId)
      yield* ignoreNotFound(
        send(
          'cognito',
          new DeleteManagedLoginBrandingCommand({
            UserPoolId: userPoolId,
            ManagedLoginBrandingId: style.ManagedLoginBrandingId,
          }),
        ),
      );
    yield* ignoreNotFound(
      send('cognito', new DeleteUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: id })),
    );
    yield* Effect.logInfo('deleted app client');
    return true;
  },
  (effect, _userPoolId, name) => Effect.annotateLogs(effect, { resource: `user-pool-client ${name}` }),
);

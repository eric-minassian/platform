import { describe, expect, it } from '@effect/vitest';
import { ACCOUNT_SCOPE } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { ensureUserPoolClient } from '../src/drivers/cognito.ts';
import { fakeAws } from './support.ts';

/** An account whose Cognito records what it's sent; `existing` is a client it lists already. */
function cognito(target: 'aws' | 'emulator', existing?: string) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const aws = fakeAws(
    ({ name, input }) => {
      sent.push({ name, input });
      if (name === 'ListUserPoolClientsCommand')
        return { UserPoolClients: existing ? [{ ClientName: 'shop--prod', ClientId: existing }] : [] };
      if (name === 'CreateUserPoolClientCommand') return { UserPoolClient: { ClientId: 'new' } };
      return {};
    },
    { target },
  );
  return { ...aws, sent };
}

const spec = {
  userPoolId: 'us-east-1_pool',
  name: 'shop--prod',
  callbackUrls: ['https://shop.example.com/__platform/auth/callback'],
  logoutUrls: ['https://shop.example.com/'],
  account: true,
};

describe('stage clients', () => {
  it.effect('may write no address, however they sign in and whether new or updated', () =>
    Effect.gen(function* () {
      for (const [target, existing] of [
        ['aws', undefined],
        ['aws', 'c1'],
        ['emulator', undefined],
      ] as const) {
        const { run, sent } = cognito(target, existing);
        yield* run(ensureUserPoolClient(spec));
        const written = sent.find((c) => /^(Create|Update)UserPoolClientCommand$/.test(c.name))!;
        expect(written.name).toBe(existing ? 'UpdateUserPoolClientCommand' : 'CreateUserPoolClientCommand');
        const attributes = written.input.WriteAttributes as string[];
        // A token that could change the address could move the account and reset its password.
        expect(attributes).not.toContain('email');
        expect(attributes).not.toContain('phone_number');
        expect(attributes).toContain('name');
      }
    }),
  );

  it.effect('let managed login offer passkeys, with the account scope only for `auth.account`', () =>
    Effect.gen(function* () {
      const { run, sent } = cognito('aws');
      yield* run(ensureUserPoolClient(spec));
      yield* run(ensureUserPoolClient({ ...spec, account: false }));
      const [account, plain] = sent
        .filter((c) => c.name === 'CreateUserPoolClientCommand')
        .map((c) => c.input);
      expect(account?.ExplicitAuthFlows).toEqual(['ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_AUTH']);
      expect(account?.AllowedOAuthScopes).toContain(ACCOUNT_SCOPE);
      expect(plain?.AllowedOAuthScopes).not.toContain(ACCOUNT_SCOPE);
    }),
  );
});

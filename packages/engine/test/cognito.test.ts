import { ACCOUNT_SCOPE } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { ensureUserPoolClient } from '../src/drivers/cognito.ts';
import type { EngineContext } from '../src/util.ts';

/** A context whose Cognito records what it's sent; `existing` is a client it lists already. */
function cognito(target: EngineContext['target'], existing?: string) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const send = async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    sent.push({ name: cmd.constructor.name, input: cmd.input });
    if (cmd.constructor.name === 'ListUserPoolClientsCommand')
      return { UserPoolClients: existing ? [{ ClientName: 'shop--prod', ClientId: existing }] : [] };
    if (cmd.constructor.name === 'CreateUserPoolClientCommand')
      return { UserPoolClient: { ClientId: 'new' } };
    return {};
  };
  const ctx = {
    clients: new Proxy({}, { get: () => ({ send }) }),
    region: 'us-east-1',
    target,
    log: () => {},
    accountId: async () => '111122223333',
  } as unknown as EngineContext;
  return { ctx, sent };
}

const spec = {
  userPoolId: 'us-east-1_pool',
  name: 'shop--prod',
  callbackUrls: ['https://shop.example.com/__platform/auth/callback'],
  logoutUrls: ['https://shop.example.com/'],
  account: true,
};

describe('stage clients', () => {
  it('may write no address, however they sign in and whether new or updated', async () => {
    for (const [target, existing] of [
      ['aws', undefined],
      ['aws', 'c1'],
      ['emulator', undefined],
    ] as const) {
      const { ctx, sent } = cognito(target, existing);
      await ensureUserPoolClient(ctx, spec);
      const written = sent.find((c) => /^(Create|Update)UserPoolClientCommand$/.test(c.name))!;
      expect(written.name).toBe(existing ? 'UpdateUserPoolClientCommand' : 'CreateUserPoolClientCommand');
      const attributes = written.input.WriteAttributes as string[];
      // A token that could change the address could move the account and reset its password.
      expect(attributes).not.toContain('email');
      expect(attributes).not.toContain('phone_number');
      expect(attributes).toContain('name');
    }
  });

  it('let managed login offer passkeys, with the account scope only for `auth.account`', async () => {
    const { ctx, sent } = cognito('aws');
    await ensureUserPoolClient(ctx, spec);
    await ensureUserPoolClient(ctx, { ...spec, account: false });
    const [account, plain] = sent.filter((c) => c.name === 'CreateUserPoolClientCommand').map((c) => c.input);
    expect(account?.ExplicitAuthFlows).toEqual(['ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_AUTH']);
    expect(account?.AllowedOAuthScopes).toContain(ACCOUNT_SCOPE);
    expect(plain?.AllowedOAuthScopes).not.toContain(ACCOUNT_SCOPE);
  });
});

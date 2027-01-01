import { describe, expect, it } from '@effect/vitest';
import { ACCOUNT_SCOPE } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { deleteUserPoolClient, ensureUserPoolClient } from '../src/drivers/cognito.ts';
import { awsError, fakeAws, rejection } from './support.ts';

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

describe('deleting a stage’s client', () => {
  /**
   * A pool of clients (name to id) and styles (id to client), as Cognito keeps them: deleting a
   * client leaves its style, which then can't be found by the client.
   */
  function pool(
    initial: { clients?: Record<string, string>; styles?: Record<string, string> },
    { target = 'aws', fail }: { target?: 'aws' | 'emulator'; fail?: Record<string, string> } = {},
  ) {
    const clients = new Map(Object.entries(initial.clients ?? {}));
    const styles = new Map(Object.entries(initial.styles ?? {}));
    const sent: string[] = [];
    const aws = fakeAws(
      ({ name, input }) => {
        sent.push(name);
        if (fail?.[name]) throw awsError(fail[name]);
        const hasClient = [...clients.values()].includes(String(input.ClientId));
        switch (name) {
          case 'ListUserPoolClientsCommand':
            return {
              UserPoolClients: [...clients].map(([ClientName, ClientId]) => ({ ClientName, ClientId })),
            };
          case 'DescribeManagedLoginBrandingByClientCommand': {
            const style = hasClient && [...styles].find(([, client]) => client === input.ClientId)?.[0];
            if (!style) throw awsError('ResourceNotFoundException');
            return { ManagedLoginBranding: { ManagedLoginBrandingId: style } };
          }
          case 'DeleteManagedLoginBrandingCommand':
            if (!styles.delete(String(input.ManagedLoginBrandingId)))
              throw awsError('ResourceNotFoundException');
            return {};
          case 'DeleteUserPoolClientCommand':
            if (!hasClient) throw awsError('ResourceNotFoundException');
            for (const [n, id] of clients) if (id === input.ClientId) clients.delete(n);
            return {};
          default:
            throw new Error(`unexpected ${name}`);
        }
      },
      { target },
    );
    return { ...aws, clients, styles, sent };
  }
  const both = {
    clients: { 'shop--prod': 'c1', 'shop--pr-7': 'c2' },
    styles: { 'style-1': 'c1', 'style-2': 'c2' },
  };

  it.effect('takes its style along, and no other client’s', () =>
    Effect.gen(function* () {
      const p = pool(both);
      expect(yield* p.run(deleteUserPoolClient('pool', 'shop--pr-7'))).toBe(true);
      expect([...p.clients.keys()]).toEqual(['shop--prod']);
      expect([...p.styles.keys()]).toEqual(['style-1']);
      // The style first: it couldn't be found after.
      expect(p.sent.filter((n) => n.startsWith('Delete'))).toEqual([
        'DeleteManagedLoginBrandingCommand',
        'DeleteUserPoolClientCommand',
      ]);
    }),
  );

  it.effect('keeps the client when its style can’t be deleted, so the next try still finds the style', () =>
    Effect.gen(function* () {
      const fail: Record<string, string> = {
        DeleteManagedLoginBrandingCommand: 'ConcurrentModificationException',
      };
      const p = pool(both, { fail });
      expect(yield* rejection(p.run(deleteUserPoolClient('pool', 'shop--pr-7')))).toThrow(
        'ConcurrentModificationException',
      );
      expect(p.clients.has('shop--pr-7')).toBe(true);
      delete fail.DeleteManagedLoginBrandingCommand;
      yield* p.run(deleteUserPoolClient('pool', 'shop--pr-7'));
      expect([...p.styles.keys()]).toEqual(['style-1']);
      expect([...p.clients.keys()]).toEqual(['shop--prod']);
    }),
  );

  it.effect('deletes a client without a style, and one whose style went meanwhile', () =>
    Effect.gen(function* () {
      const unstyled = pool({ clients: both.clients });
      yield* unstyled.run(deleteUserPoolClient('pool', 'shop--pr-7'));
      expect([...unstyled.clients.keys()]).toEqual(['shop--prod']);
      expect(unstyled.sent).not.toContain('DeleteManagedLoginBrandingCommand');

      const raced = pool(both, { fail: { DeleteManagedLoginBrandingCommand: 'ResourceNotFoundException' } });
      yield* raced.run(deleteUserPoolClient('pool', 'shop--pr-7'));
      expect([...raced.clients.keys()]).toEqual(['shop--prod']);
    }),
  );

  it.effect('asks for no style where there’s no client, or in the emulator, which has none', () =>
    Effect.gen(function* () {
      const gone = pool(both);
      expect(yield* gone.run(deleteUserPoolClient('pool', 'shop--pr-9'))).toBe(false);
      expect(gone.sent).toEqual(['ListUserPoolClientsCommand']);

      const local = pool(both, { target: 'emulator' });
      yield* local.run(deleteUserPoolClient('pool', 'shop--pr-7'));
      expect(local.sent).toEqual(['ListUserPoolClientsCommand', 'DeleteUserPoolClientCommand']);
    }),
  );
});

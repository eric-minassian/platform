import { MFA_CLAIM } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { createTokenClaims, type PreTokenGenerationEvent } from '../src/token-claims.ts';

const event = (): PreTokenGenerationEvent => ({
  version: '2',
  triggerSource: 'TokenGeneration_HostedAuth',
  userPoolId: 'us-east-1_pool',
  userName: 'user-1',
  request: { userAttributes: { sub: 'user-1' }, scopes: ['openid'] },
  // What Cognito sends before a trigger answers.
  response: { claimsAndScopeOverrideDetails: [] },
});

function claims(settings: () => Promise<readonly string[]>, timeoutMs = 1_000) {
  const logged: Array<Record<string, unknown>> = [];
  const handler = createTokenClaims({
    mfaSettings: settings,
    log: (message, fields) => logged.push({ message, ...fields }),
    timeoutMs,
  });
  return { handler, logged };
}

describe('token claims trigger', () => {
  it('adds the claim to ID and access tokens of a user with an authenticator app on', async () => {
    const asked: string[] = [];
    const { handler } = claims(async () => {
      asked.push('x');
      return ['SOFTWARE_TOKEN_MFA'];
    });
    const out = await handler(event());
    expect(asked).toHaveLength(1);
    // Groups and scopes aren't named, so Cognito keeps them.
    expect(out.response).toEqual({
      claimsAndScopeOverrideDetails: {
        idTokenGeneration: { claimsToAddOrOverride: { [MFA_CLAIM]: true } },
        accessTokenGeneration: { claimsToAddOrOverride: { [MFA_CLAIM]: true } },
      },
    });
  });

  it('leaves other users’ tokens alone', async () => {
    for (const settings of [[], ['SMS_MFA']]) {
      const { handler } = claims(async () => settings);
      expect(await handler(event())).toEqual(event());
    }
  });

  it('never fails a sign-in: an error or a slow lookup answers the event unchanged, and says why', async () => {
    const failing = claims(async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });
    });
    expect(await failing.handler(event())).toEqual(event());
    expect(failing.logged).toEqual([
      {
        message: 'left the tokens without the mfa claim',
        reason: 'TooManyRequestsException: Rate exceeded',
        triggerSource: 'TokenGeneration_HostedAuth',
      },
    ]);
    const slow = claims(() => new Promise(() => {}), 20);
    expect(await slow.handler(event())).toEqual(event());
    expect(slow.logged[0]?.reason).toBe('Error: no answer within 20 ms');
  });
});

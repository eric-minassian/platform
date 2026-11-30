/**
 * The shared user pool's pre-token-generation trigger (event version 2, for
 * ID and access tokens): adds `MFA_CLAIM: true` to both when the user has an
 * authenticator app on, so app servers can tell (`user.mfa`) without a call.
 * Cognito runs it whenever it issues tokens, refreshes included.
 *
 * It must never stand in the way of a sign-in: Cognito fails the sign-in
 * when a trigger errors or takes over 5 s. So the lookup has its own short
 * deadline, and any failure answers the event unchanged and logs why; the
 * claim is then absent, which reads as "no authenticator app" (an app that
 * requires one refuses rather than lets in).
 */
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
// A subpath, not the package root: the root pulls in Effect, which would slow every sign-in's cold start.
import { MFA_CLAIM } from '@ericminassian/platform-core/auth';

/** What Cognito sends a version 2 trigger (the fields read here). */
export interface PreTokenGenerationEvent {
  version?: string;
  triggerSource?: string;
  userPoolId: string;
  userName: string;
  request?: unknown;
  /** Cognito sends `[]` or null here; the trigger's answer replaces it. */
  response: { claimsAndScopeOverrideDetails?: unknown };
}

export interface TokenClaimsDeps {
  /** The user's `UserMFASettingList` (AdminGetUser). */
  mfaSettings(userPoolId: string, userName: string): Promise<readonly string[]>;
  log(message: string, fields: Record<string, unknown>): void;
  /** How long the lookup may take before the event goes back unchanged. */
  timeoutMs: number;
}

const TOTP = 'SOFTWARE_TOKEN_MFA';

export function createTokenClaims(
  deps: TokenClaimsDeps,
): (event: PreTokenGenerationEvent) => Promise<PreTokenGenerationEvent> {
  return async (event) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${deps.timeoutMs} ms`)), deps.timeoutMs);
      });
      const settings = await Promise.race([deps.mfaSettings(event.userPoolId, event.userName), deadline]);
      if (!settings.includes(TOTP)) return event;
      // Groups, roles and scopes are left out, so Cognito keeps them as they are.
      const claimsToAddOrOverride = { [MFA_CLAIM]: true };
      event.response = {
        claimsAndScopeOverrideDetails: {
          idTokenGeneration: { claimsToAddOrOverride },
          accessTokenGeneration: { claimsToAddOrOverride },
        },
      };
      return event;
    } catch (e) {
      deps.log('left the tokens without the mfa claim', {
        reason: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
        triggerSource: event.triggerSource,
      });
      return event;
    } finally {
      clearTimeout(timer);
    }
  };
}

const cognito = new CognitoIdentityProviderClient({
  // Inside Cognito's 5 s for the whole trigger, with room for a cold start.
  maxAttempts: 2,
  requestHandler: { connectionTimeout: 1_000, requestTimeout: 1_500 },
});

export const handler = createTokenClaims({
  mfaSettings: async (UserPoolId, Username) =>
    (await cognito.send(new AdminGetUserCommand({ UserPoolId, Username }))).UserMFASettingList ?? [],
  log: (message, fields) => console.warn(JSON.stringify({ message, ...fields })),
  timeoutMs: 3_000,
});

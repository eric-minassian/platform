/**
 * The control plane's routes: `PlatformApi` (`/v1`) with its handlers, the
 * console's sign-in (`/auth`), and the error bodies the router answers
 * itself. Still needs the services the handlers call: `src/server.ts`
 * provides the AWS-backed ones, the demo and tests their own.
 */
import { PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Layer } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { AdminOnlyLive, AuthenticatedLive, ConsoleSession, MemberOnlyLive } from '../auth.ts';
import { Access } from './access.ts';
import { AdminLive } from './admin.ts';
import { AlertsLive } from './alerts.ts';
import { AnalyticsLive } from './analytics.ts';
import { AppsLive } from './apps.ts';
import { ChangesLive } from './changes.ts';
import { DeploymentsLive, StagesLive } from './deployments.ts';
import { RequestValidationLive, RouterErrorsLive } from './errors.ts';
import { FlagsLive } from './flags.ts';
import { GateLive } from './gate.ts';
import { ManageLive } from './manage.ts';
import { ObserveLive } from './observe.ts';
import { OrgsLive } from './orgs.ts';
import { PublicLive } from './public.ts';
import { ConsoleSignInLive, SessionLive } from './session.ts';

/**
 * Every group's handlers and the contract's middleware, but `Authenticated`
 * (who is calling): the routes' (`HttpRoutes`) and the tests' (`HttpApiTest`)
 * over the services given to them.
 */
export const ApiHandlers = Layer.mergeAll(
  SessionLive,
  PublicLive,
  AppsLive,
  OrgsLive,
  StagesLive,
  DeploymentsLive,
  ObserveLive,
  AlertsLive,
  ChangesLive,
  ManageLive,
  AnalyticsLive,
  FlagsLive,
  AdminLive,
).pipe(
  Layer.provideMerge(Layer.mergeAll(MemberOnlyLive, AdminOnlyLive, RequestValidationLive)),
  Layer.provide(Access.layer),
);

/**
 * Every route, with who is calling left to `Authenticated`: the console's
 * sessions and the platform's tokens on AWS (`HttpLive`), the demo's own
 * sign-in in the demo.
 */
export const HttpRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(PlatformApi),
  ConsoleSignInLive,
  GateLive,
  RouterErrorsLive,
).pipe(Layer.provide(ApiHandlers), Layer.provide(ConsoleSession.layer));

export const HttpLive = HttpRoutes.pipe(
  Layer.provide(AuthenticatedLive),
  Layer.provide(ConsoleSession.layer),
);

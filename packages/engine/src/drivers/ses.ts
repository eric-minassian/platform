import {
  CreateConfigurationSetCommand,
  CreateConfigurationSetEventDestinationCommand,
  CreateEmailIdentityCommand,
  CreateTenantCommand,
  CreateTenantResourceAssociationCommand,
  DeleteConfigurationSetCommand,
  DeleteTenantCommand,
  DeleteTenantResourceAssociationCommand,
  type EventDestination,
  type EventType,
  GetConfigurationSetCommand,
  type GetConfigurationSetCommandOutput,
  GetConfigurationSetEventDestinationsCommand,
  GetEmailIdentityCommand,
  GetTenantCommand,
  ListTenantResourcesCommand,
  PutConfigurationSetReputationOptionsCommand,
  PutTenantSuppressionAttributesCommand,
  type Tag,
  TagResourceCommand,
  type Tenant,
  type TenantSuppressionAttributes,
  UpdateConfigurationSetEventDestinationCommand,
} from '@aws-sdk/client-sesv2';
import { Effect } from 'effect';
import { Aws, send } from '../aws.ts';
import { ignoreNotFound, ResourceFailed } from '../errors.ts';
import { configurationSetArn, emailIdentityArn } from '../policy.ts';
import { tagList } from '../util.ts';

/**
 * Amazon SES: each stage that declares `email` is a tenant plus a
 * configuration set, both named `names.emailTenant`, associated with the
 * platform's one domain identity (the foundation stack verifies it; the
 * emulator's comes from `ensureLocal`). Found by name, like everything else
 * the engine owns.
 *
 * The tenant is what isolates apps from each other: SES keeps its own
 * suppression list, reports its metrics, and pauses only it when its
 * reputation policy (SES's default, `standard`) sees too many bounces or
 * complaints.
 */

/** Every stage tenant keeps its own list, fed by hard bounces and complaints. */
export const TENANT_SUPPRESSION = {
  SuppressedReasons: ['BOUNCE', 'COMPLAINT'],
  SuppressionScope: 'TENANT',
} as const satisfies TenantSuppressionAttributes;

export interface TenantState {
  name: string;
  id: string;
  arn: string;
}

// ---------------------------------------------------------------- configuration sets

export const getConfigurationSet = Effect.fn('getConfigurationSet')(function* (name: string) {
  return (yield* ignoreNotFound(
    send('ses', new GetConfigurationSetCommand({ ConfigurationSetName: name })),
  )) satisfies GetConfigurationSetCommandOutput | undefined;
});

/**
 * The stage's configuration set, with reputation metrics on (they feed the
 * console's bounce and complaint rates). Sends name it with the tenant, which
 * is also what the stage role's grant covers.
 */
export const ensureConfigurationSet = Effect.fn('ensureConfigurationSet')(
  function* (spec: { name: string; tags: Record<string, string> }) {
    const aws = yield* Aws;
    const arn = configurationSetArn(aws.region, yield* aws.accountId, spec.name);
    const existing = yield* getConfigurationSet(spec.name);
    if (!existing) {
      yield* send(
        'ses',
        new CreateConfigurationSetCommand({
          ConfigurationSetName: spec.name,
          ReputationOptions: { ReputationMetricsEnabled: true },
          Tags: tagList(spec.tags),
        }),
      );
      yield* Effect.logInfo('created configuration set');
      return { name: spec.name, arn };
    }
    if (!existing.ReputationOptions?.ReputationMetricsEnabled) {
      yield* send(
        'ses',
        new PutConfigurationSetReputationOptionsCommand({
          ConfigurationSetName: spec.name,
          ReputationMetricsEnabled: true,
        }),
      );
      yield* Effect.logInfo('turned on reputation metrics');
    }
    yield* ensureTags(arn, existing.Tags, spec.tags);
    return { name: spec.name, arn };
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `configuration-set ${spec.name}` }),
);

/** Its event destination's name: the set is the stage's own, so it needs no more than one. */
const EVENT_DESTINATION = 'platform';
/** What becomes of a message. Not opens or clicks: those rewrite what the app sends. */
const MESSAGE_EVENTS = [
  'SEND',
  'DELIVERY',
  'DELIVERY_DELAY',
  'BOUNCE',
  'COMPLAINT',
  'REJECT',
] as const satisfies readonly EventType[];

/**
 * Has SES publish what becomes of the stage's messages to EventBridge's
 * default bus (the only one it can), where the foundation stack's rule hands
 * them to the control plane. They go with the configuration set.
 */
export const ensureMessageEvents = Effect.fn('ensureMessageEvents')(
  function* (configurationSet: string) {
    const aws = yield* Aws;
    const wanted = {
      Enabled: true,
      MatchingEventTypes: [...MESSAGE_EVENTS],
      EventBridgeDestination: {
        EventBusArn: `arn:aws:events:${aws.region}:${yield* aws.accountId}:event-bus/default`,
      },
    };
    const { EventDestinations = [] } = yield* send(
      'ses',
      new GetConfigurationSetEventDestinationsCommand({ ConfigurationSetName: configurationSet }),
    );
    const existing = EventDestinations.find((d) => d.Name === EVENT_DESTINATION);
    if (existing && sameDestination(existing, wanted)) return;
    const input = {
      ConfigurationSetName: configurationSet,
      EventDestinationName: EVENT_DESTINATION,
      EventDestination: wanted,
    };
    yield* existing
      ? send('ses', new UpdateConfigurationSetEventDestinationCommand(input))
      : send('ses', new CreateConfigurationSetEventDestinationCommand(input));
    yield* Effect.logInfo("SES reports what becomes of the stage's messages");
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `configuration-set ${name}` }),
);

export const deleteConfigurationSet = Effect.fn('deleteConfigurationSet')(
  function* (name: string) {
    const res = yield* ignoreNotFound(
      send('ses', new DeleteConfigurationSetCommand({ ConfigurationSetName: name })),
    );
    if (res === undefined) return false;
    yield* Effect.logInfo('deleted configuration set');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `configuration-set ${name}` }),
);

// ---------------------------------------------------------------- tenants

export const getTenant = Effect.fn('getTenant')(function* (name: string) {
  const res = yield* ignoreNotFound(send('ses', new GetTenantCommand({ TenantName: name })));
  return res?.Tenant ? yield* tenantState(res.Tenant) : undefined;
});

/**
 * The stage's tenant, created with the platform's suppression settings. An
 * existing one keeps its id (and so its suppression list, metrics and any
 * pause); only its tags and suppression settings are brought in line.
 */
export const ensureTenant = Effect.fn('ensureTenant')(
  function* (spec: { name: string; tags: Record<string, string> }) {
    const existing = yield* ignoreNotFound(send('ses', new GetTenantCommand({ TenantName: spec.name })));
    if (!existing?.Tenant) {
      const created = yield* send(
        'ses',
        new CreateTenantCommand({
          TenantName: spec.name,
          Tags: tagList(spec.tags),
          SuppressionAttributes: TENANT_SUPPRESSION,
        }),
      );
      yield* Effect.logInfo('created tenant');
      // Checked rather than assumed: a tenant left on the account's list would share
      // suppressions (and their reputation cost) with every other app.
      if (!sameSuppression(created.SuppressionAttributes)) yield* putTenantSuppression(spec.name);
      return yield* tenantState(created);
    }
    const state = yield* tenantState(existing.Tenant);
    yield* ensureTags(state.arn, existing.Tenant.Tags, spec.tags);
    if (!sameSuppression(existing.Tenant.SuppressionAttributes)) yield* putTenantSuppression(spec.name);
    return state;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `email-tenant ${spec.name}` }),
);

/** Point the tenant at its own suppression list (`TENANT_SUPPRESSION`). */
export const putTenantSuppression = Effect.fn('putTenantSuppression')(
  function* (name: string) {
    yield* send(
      'ses',
      new PutTenantSuppressionAttributesCommand({ TenantName: name, ...TENANT_SUPPRESSION }),
    );
    yield* Effect.logInfo('tenant keeps its own suppression list');
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `email-tenant ${name}` }),
);

/** ARNs of everything associated with the tenant (identities, configuration sets, templates). */
export const listTenantResources = Effect.fn('listTenantResources')(function* (name: string) {
  const out: string[] = [];
  let NextToken: string | undefined;
  do {
    const res = yield* send(
      'ses',
      new ListTenantResourcesCommand({ TenantName: name, ...(NextToken ? { NextToken } : {}) }),
    );
    for (const r of res.TenantResources ?? []) if (r.ResourceArn) out.push(r.ResourceArn);
    NextToken = res.NextToken;
  } while (NextToken);
  return out;
});

/**
 * Associate exactly `resourceArns` (the domain identity and the stage's
 * configuration set) with the tenant: a send that names the tenant may only
 * use resources associated with it. SES refuses a second association of the
 * same resource (AlreadyExists), so this lists first.
 */
export const ensureTenantResources = Effect.fn('ensureTenantResources')(
  function* (name: string, resourceArns: readonly string[]) {
    const current = new Set(yield* listTenantResources(name));
    for (const arn of resourceArns) {
      if (current.has(arn)) continue;
      yield* send('ses', new CreateTenantResourceAssociationCommand({ TenantName: name, ResourceArn: arn }));
      yield* Effect.logInfo(`associated ${arn.slice(arn.lastIndexOf(':') + 1)}`);
    }
    for (const arn of current) {
      if (resourceArns.includes(arn)) continue;
      yield* ignoreNotFound(
        send('ses', new DeleteTenantResourceAssociationCommand({ TenantName: name, ResourceArn: arn })),
      );
      yield* Effect.logInfo(`dissociated ${arn.slice(arn.lastIndexOf(':') + 1)}`);
    }
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `email-tenant ${name}` }),
);

/**
 * Delete the tenant (its suppression list and metrics go with it). Its
 * associations are removed first so the identity and configuration set are
 * free of it whatever SES does with them on delete.
 */
export const deleteTenant = Effect.fn('deleteTenant')(
  function* (name: string) {
    const resources = yield* ignoreNotFound(listTenantResources(name));
    if (resources === undefined) return false;
    for (const arn of resources) {
      yield* ignoreNotFound(
        send('ses', new DeleteTenantResourceAssociationCommand({ TenantName: name, ResourceArn: arn })),
      );
    }
    const res = yield* ignoreNotFound(send('ses', new DeleteTenantCommand({ TenantName: name })));
    if (res === undefined) return false;
    yield* Effect.logInfo('deleted tenant');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `email-tenant ${name}` }),
);

// ---------------------------------------------------------------- identities

/**
 * A domain identity, created when missing. Only `ensureLocal` uses this: in
 * AWS the foundation stack owns the identity and its DNS records. Returns its
 * ARN (SES doesn't report one).
 */
export const ensureEmailIdentity = Effect.fn('ensureEmailIdentity')(
  function* (spec: { domain: string; tags: Record<string, string> }) {
    const aws = yield* Aws;
    const arn = emailIdentityArn(aws.region, yield* aws.accountId, spec.domain);
    const existing = yield* ignoreNotFound(
      send('ses', new GetEmailIdentityCommand({ EmailIdentity: spec.domain })),
    );
    if (!existing) {
      yield* send(
        'ses',
        new CreateEmailIdentityCommand({ EmailIdentity: spec.domain, Tags: tagList(spec.tags) }),
      );
      yield* Effect.logInfo('created domain identity');
    }
    return { domain: spec.domain, arn };
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `email-identity ${spec.domain}` }),
);

// ---------------------------------------------------------------- helpers

const tenantState = (t: Pick<Tenant, 'TenantName' | 'TenantId' | 'TenantArn'>) =>
  t.TenantName && t.TenantId && t.TenantArn
    ? Effect.succeed<TenantState>({ name: t.TenantName, id: t.TenantId, arn: t.TenantArn })
    : Effect.fail(new ResourceFailed({ message: 'SES returned a tenant without its name, id or ARN' }));

function sameSuppression(a: TenantSuppressionAttributes | undefined): boolean {
  const reasons = (a?.SuppressedReasons ?? []).toSorted().join(',');
  return (
    a?.SuppressionScope === TENANT_SUPPRESSION.SuppressionScope &&
    reasons === TENANT_SUPPRESSION.SuppressedReasons.toSorted().join(',')
  );
}

type Destination = Pick<EventDestination, 'Enabled' | 'MatchingEventTypes' | 'EventBridgeDestination'>;

const sameDestination = (a: Destination, b: Destination): boolean =>
  a.Enabled === b.Enabled &&
  a.EventBridgeDestination?.EventBusArn === b.EventBridgeDestination?.EventBusArn &&
  (a.MatchingEventTypes ?? []).toSorted().join() === (b.MatchingEventTypes ?? []).toSorted().join();

/** Add or correct the platform's tags; tags someone else added stay. */
const ensureTags = Effect.fnUntraced(function* (
  arn: string,
  current: Tag[] | undefined,
  wanted: Record<string, string>,
) {
  const have = new Map((current ?? []).map((t) => [t.Key, t.Value]));
  const missing = Object.entries(wanted).filter(([k, v]) => have.get(k) !== v);
  if (!missing.length) return;
  yield* send(
    'ses',
    new TagResourceCommand({ ResourceArn: arn, Tags: missing.map(([Key, Value]) => ({ Key, Value })) }),
  );
});

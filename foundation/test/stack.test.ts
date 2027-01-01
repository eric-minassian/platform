import { readFileSync } from 'node:fs';
import {
  cognitoIssuer,
  DEFAULT_RESPONSE_HEADERS,
  EDGE_FLOOR_JOB,
  EDGE_LOG_FIELDS,
  EMAIL_EVENT_JOB,
  EMAIL_MESSAGE_DAYS,
  emailDomain,
  emailMailFromDomain,
  NOT_FOUND_PATH,
  type PlatformConfig,
  names,
  platformNames,
  REALTIME_TOKEN_PATTERN,
  REPLAY_RETENTION_DAYS,
  TELEMETRY_BATCH_JOB,
  TELEMETRY_BATCH_RETENTION_DAYS,
  TELEMETRY_BUFFER_SECONDS,
} from '@ericminassian/platform-core';
import { INGEST_ENV } from '@ericminassian/platform-engine/analytics';
import { COMPILE_CACHE_FUNCTION } from '@ericminassian/platform-engine/compile-cache';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import config from '../../platform.config.ts';
import {
  ANALYTICS_URL_OUTPUT,
  EMAIL_EVENTS_OUTPUT,
  FOUNDATION_STACK,
  FoundationStack,
  headersFunctionName,
  routerFunctionName,
  TELEMETRY_OUTPUTS,
} from '../src/stack.ts';

const account = '123456789012';
const delegationRole = 'arn:aws:iam::210987654321:role/route53-delegation-platform-ericminassian-com';
// The feature flags `cdk synth` runs with, so the template matches a real deploy.
const { context } = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8')) as {
  context: Record<string, unknown>;
};

function synth(opts: { alertEmail?: string; config?: PlatformConfig } = {}): Template {
  const stack = new FoundationStack(new App({ context }), FOUNDATION_STACK, {
    env: { account, region: config.region },
    config: opts.config ?? config,
    dnsDelegationRoleArn: delegationRole,
    ...(opts.alertEmail ? { alertEmail: opts.alertEmail } : {}),
  });
  return Template.fromStack(stack);
}

const template = synth({ alertEmail: 'alerts@example.com' });
const mailDomain = emailDomain(config.zone);

/** Logical id of the one resource of `type` whose properties match `props`. */
function logicalId(type: string, props: Record<string, unknown>): string {
  const ids = Object.keys(template.findResources(type, { Properties: props }));
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

describe('foundation stack', () => {
  it('keeps the names the engine, control plane and CLI address', () => {
    for (const bucket of [
      platformNames.artifactsBucket(account, config.region),
      platformNames.sitesBucket(account, config.region),
      platformNames.storageBucket(account, config.region),
      platformNames.replayBucket(account, config.region),
      platformNames.telemetryBucket(account, config.region),
    ])
      template.hasResourceProperties('AWS::S3::Bucket', { BucketName: bucket });
    template.hasResourceProperties('AWS::DynamoDB::Table', { TableName: platformNames.stateTable });
    // Named outright: a table switching from on-demand needs BillingMode in the template.
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: platformNames.telemetryTable,
      BillingMode: 'PROVISIONED',
      ProvisionedThroughput: { ReadCapacityUnits: 25, WriteCapacityUnits: 25 },
    });
    template.hasResourceProperties('AWS::CloudFront::KeyValueStore', { Name: platformNames.keyValueStore });
    template.hasResourceProperties('AWS::CloudFront::Function', {
      Name: routerFunctionName(config.consoleHost),
    });
    template.hasResourceProperties('AWS::Cognito::UserPool', { UserPoolName: platformNames.userPool });
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: platformNames.boundaryPolicy,
      Path: '/platform/',
    });
    for (const role of [
      platformNames.controlPlaneRole,
      platformNames.ciRole,
      platformNames.telemetryLogsRole,
    ])
      template.hasResourceProperties('AWS::IAM::Role', { RoleName: role, Path: '/platform/' });
    template.hasResourceProperties('AWS::KinesisFirehose::DeliveryStream', {
      DeliveryStreamName: platformNames.telemetryStream,
    });
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: platformNames.alertsTopic });
    template.hasResourceProperties('AWS::SSM::Parameter', { Name: platformNames.runtimeConfigParameter });
    template.hasResourceProperties('AWS::AppSync::Api', { Name: platformNames.realtimeApi });
    for (const fn of [
      platformNames.realtimeAuthorizer,
      platformNames.notFoundFunction,
      platformNames.analyticsFunction,
    ])
      template.hasResourceProperties('AWS::Lambda::Function', { FunctionName: fn });
    template.hasResourceProperties('AWS::SES::EmailIdentity', { EmailIdentity: mailDomain });
  });

  describe('realtime', () => {
    const api = () => logicalId('AWS::AppSync::Api', { Name: platformNames.realtimeApi });
    const authorizer = () =>
      logicalId('AWS::Lambda::Function', { FunctionName: platformNames.realtimeAuthorizer });

    it('lets only IAM publish, and subscribers in with the API key, a checked token or IAM', () => {
      template.hasResourceProperties('AWS::AppSync::Api', {
        Name: platformNames.realtimeApi,
        EventConfig: {
          AuthProviders: [
            { AuthType: 'API_KEY' },
            { AuthType: 'AWS_IAM' },
            {
              AuthType: 'AWS_LAMBDA',
              LambdaAuthorizerConfig: {
                AuthorizerUri: { 'Fn::GetAtt': [authorizer(), 'Arn'] },
                AuthorizerResultTtlInSeconds: 300,
                IdentityValidationExpression: REALTIME_TOKEN_PATTERN,
              },
            },
          ],
          ConnectionAuthModes: [{ AuthType: 'API_KEY' }, { AuthType: 'AWS_IAM' }, { AuthType: 'AWS_LAMBDA' }],
          DefaultPublishAuthModes: [{ AuthType: 'AWS_IAM' }],
          DefaultSubscribeAuthModes: [{ AuthType: 'AWS_LAMBDA' }],
        },
      });
      // The control plane owns the key (nightly extension); a stack copy would be reverted.
      template.resourceCountIs('AWS::AppSync::ApiKey', 0);
    });

    it('runs the authorizer on Node 24 and lets only this API invoke it', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: platformNames.realtimeAuthorizer,
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        Handler: 'index.handler',
      });
      template.hasResourceProperties('AWS::Lambda::Permission', {
        FunctionName: { 'Fn::GetAtt': [authorizer(), 'Arn'] },
        Principal: 'appsync.amazonaws.com',
        SourceArn: { 'Fn::GetAtt': [api(), 'ApiArn'] },
      });
    });

    it('lets the authorizer read stage keys and nothing else', () => {
      const policies = template.findResources('AWS::IAM::Policy') as Record<
        string,
        {
          Properties: {
            Roles: Array<{ Ref?: string }>;
            PolicyDocument: { Statement: Array<{ Action: string; Resource: unknown }> };
          };
        }
      >;
      const statements = Object.values(policies)
        .filter((p) => p.Properties.Roles.some((r) => r.Ref?.startsWith('RealtimeAuthorizer')))
        .flatMap((p) => p.Properties.PolicyDocument.Statement);
      expect(statements.map((s) => s.Action).toSorted()).toEqual(['kms:Decrypt', 'ssm:GetParameter']);
      const ssm = statements.find((s) => s.Action === 'ssm:GetParameter');
      expect(JSON.stringify(ssm?.Resource)).toContain(':parameter/platform/apps/*/*/stage-key');
    });

    it('bounds stage roles to publishing in stage namespaces', () => {
      template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
        ManagedPolicyName: platformNames.boundaryPolicy,
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({ Sid: 'StageRealtime', Action: 'appsync:EventPublish' }),
          ]),
        }),
      });
    });
  });

  describe('analytics', () => {
    const ingest = () =>
      logicalId('AWS::Lambda::Function', { FunctionName: platformNames.analyticsFunction });
    const bucket = (name: string) => logicalId('AWS::S3::Bucket', { BucketName: name });
    const replays = () => bucket(platformNames.replayBucket(account, config.region));

    it('runs the ingest on arm64 with a cap on its concurrency and the config it reads', () => {
      const pool = logicalId('AWS::Cognito::UserPool', { UserPoolName: platformNames.userPool });
      const telemetry = logicalId('AWS::DynamoDB::Table', { TableName: platformNames.telemetryTable });
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: platformNames.analyticsFunction,
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        MemorySize: 512,
        ReservedConcurrentExecutions: 50,
        Environment: {
          Variables: {
            [INGEST_ENV.table]: { Ref: telemetry },
            [INGEST_ENV.artifactsBucket]: {
              Ref: bucket(platformNames.artifactsBucket(account, config.region)),
            },
            [INGEST_ENV.replayBucket]: { Ref: replays() },
            [INGEST_ENV.secretParameter]: platformNames.analyticsSecretParameter,
            [INGEST_ENV.issuer]: {
              'Fn::Join': ['', [`https://cognito-idp.${config.region}.amazonaws.com/`, { Ref: pool }]],
            },
            [INGEST_ENV.jwksUri]: {
              'Fn::Join': [
                '',
                [
                  `https://cognito-idp.${config.region}.amazonaws.com/`,
                  { Ref: pool },
                  '/.well-known/jwks.json',
                ],
              ],
            },
            [INGEST_ENV.replaySessionsPerDay]: '1000',
            // How long its session list rows are kept: platform.config.ts's browser log retention.
            [INGEST_ENV.analyticsRetentionDays]: '{"prod":90,"other":7}',
          },
        },
      });
      expect(cognitoIssuer('r', 'p')).toBe('https://cognito-idp.r.amazonaws.com/p');
    });

    it('takes requests from anyone on its function URL, which the deploy hands the router', () => {
      const url = logicalId('AWS::Lambda::Url', {
        TargetFunctionArn: { 'Fn::GetAtt': [ingest(), 'Arn'] },
        AuthType: 'NONE',
      });
      template.hasResourceProperties('AWS::Lambda::Permission', {
        Action: 'lambda:InvokeFunctionUrl',
        Principal: '*',
        FunctionUrlAuthType: 'NONE',
        FunctionName: { 'Fn::GetAtt': [ingest(), 'Arn'] },
      });
      template.hasResourceProperties('AWS::Lambda::Permission', {
        Action: 'lambda:InvokeFunction',
        Principal: '*',
        InvokedViaFunctionUrl: true,
        FunctionName: { 'Fn::GetAtt': [ingest(), 'Arn'] },
      });
      template.hasOutput(ANALYTICS_URL_OUTPUT, { Value: { 'Fn::GetAtt': [url, 'FunctionUrl'] } });
    });

    it('lets the ingest write only its own rows, browser log groups, replays and read maps and its secret', () => {
      const policies = template.findResources('AWS::IAM::Policy') as Record<
        string,
        {
          Properties: {
            Roles: Array<{ Ref?: string }>;
            PolicyDocument: {
              Statement: Array<{ Action: string | string[]; Resource: unknown; Condition?: unknown }>;
            };
          };
        }
      >;
      const statements = Object.values(policies)
        .filter((p) => p.Properties.Roles.some((r) => r.Ref?.startsWith('AnalyticsServiceRole')))
        .flatMap((p) => p.Properties.PolicyDocument.Statement);
      const json = (v: unknown) => JSON.stringify(v);
      const of = (action: string) => statements.filter((s) => [s.Action].flat().includes(action));
      expect(statements.flatMap((s) => [s.Action].flat()).toSorted()).toEqual([
        'dynamodb:GetItem',
        'dynamodb:GetItem',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'kms:Decrypt',
        'logs:CreateLogStream',
        'logs:PutLogEvents',
        's3:GetObject',
        's3:PutObject',
        'ssm:GetParameter',
      ]);
      expect(of('dynamodb:PutItem')[0]?.Condition).toEqual({
        'ForAllValues:StringLike': {
          'dynamodb:LeadingKeys': [
            'bs#*#*#*',
            'ss#*#*#*',
            'ix#sessions',
            'gap#sessions#*#*',
            'bu#*#*#*',
            'br#*#*',
            'salt#analytics',
          ],
        },
      });
      const flags = of('dynamodb:GetItem').find((s) => !of('dynamodb:PutItem').includes(s));
      expect(flags?.Condition).toEqual({
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['flags#*#*'] },
      });
      expect(json(of('logs:PutLogEvents')[0]?.Resource)).toContain(
        ':log-group:/platform/apps/*/*/browser:log-stream:*',
      );
      expect(json(of('s3:GetObject')[0]?.Resource)).toContain('/*/*/*/maps/*');
      expect(json(of('s3:PutObject')[0]?.Resource)).toContain(replays());
      expect(json(of('ssm:GetParameter')[0]?.Resource)).toContain(
        `:parameter${platformNames.analyticsSecretParameter}`,
      );
    });

    it('keeps replays private, encrypted and for 30 days, readable from the console', () => {
      expect(REPLAY_RETENTION_DAYS).toBe(30);
      template.hasResourceProperties('AWS::S3::Bucket', {
        BucketName: platformNames.replayBucket(account, config.region),
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
        LifecycleConfiguration: {
          Rules: [
            Match.objectLike({
              Id: 'expire-replays',
              ExpirationInDays: REPLAY_RETENTION_DAYS,
              Status: 'Enabled',
            }),
          ],
        },
        CorsConfiguration: {
          CorsRules: [
            Match.objectLike({
              AllowedOrigins: [`https://${config.consoleHost}`],
              AllowedMethods: ['GET', 'HEAD'],
            }),
          ],
        },
      });
    });

    it('lets the control plane presign replays, and stage roles read only flags rows of the telemetry table', () => {
      const role = Object.values(
        template.findResources('AWS::IAM::Role', {
          Properties: { RoleName: platformNames.controlPlaneRole },
        }),
      )[0] as {
        Properties: {
          Policies: Array<{ PolicyDocument: { Statement: Array<{ Sid?: string; Resource: unknown }> } }>;
        };
      };
      const buckets = role.Properties.Policies[0]!.PolicyDocument.Statement.find(
        (st) => st.Sid === 'PlatformBuckets',
      );
      expect(buckets?.Resource).toEqual(
        expect.arrayContaining([
          { 'Fn::Join': ['', ['arn:aws:s3:::', { Ref: replays() }]] },
          { 'Fn::Join': ['', ['arn:aws:s3:::', { Ref: replays() }, '/*']] },
        ]),
      );
      template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
        ManagedPolicyName: platformNames.boundaryPolicy,
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: 'StageFlags',
              Action: 'dynamodb:GetItem',
              Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['flags#*#*'] } },
            }),
          ]),
        }),
      });
    });

    it('passes beacons through the default behavior: POST, bodies and cookies to the origin the router picks', () => {
      template.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          DefaultCacheBehavior: Match.objectLike({
            AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
            // Managed-AllViewerExceptHostHeader: every viewer header, cookie and query string, and
            // CloudFront's own headers (the viewer's address and country).
            OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
          }),
        }),
      });
    });
  });

  describe('email', () => {
    const identity = () => logicalId('AWS::SES::EmailIdentity', { EmailIdentity: mailDomain });
    const zone = () => logicalId('AWS::Route53::HostedZone', { Name: `${config.zone}.` });
    const records = (type: string) =>
      Object.values(template.findResources('AWS::Route53::RecordSet', { Properties: { Type: type } })).map(
        (r) => r.Properties as { Name: unknown; ResourceRecords: unknown[]; HostedZoneId: unknown },
      );

    it('verifies mail.<zone> with 2048-bit Easy DKIM and its own MAIL FROM domain', () => {
      template.resourceCountIs('AWS::SES::EmailIdentity', 1);
      template.hasResourceProperties('AWS::SES::EmailIdentity', {
        EmailIdentity: 'mail.platform.ericminassian.com',
        DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' },
        MailFromAttributes: {
          MailFromDomain: emailMailFromDomain(mailDomain),
          BehaviorOnMxFailure: 'USE_DEFAULT_VALUE',
        },
        Tags: Match.arrayWith([{ Key: 'platform:component', Value: 'email' }]),
      });
    });

    it('publishes its DKIM, MAIL FROM and DMARC records in the platform zone, not at its apex', () => {
      const dkim = records('CNAME');
      expect(dkim.map((r) => r.Name)).toEqual(
        [1, 2, 3].map((n) => ({ 'Fn::GetAtt': [identity(), `DkimDNSTokenName${n}`] })),
      );
      expect(dkim.map((r) => r.ResourceRecords)).toEqual(
        [1, 2, 3].map((n) => [{ 'Fn::GetAtt': [identity(), `DkimDNSTokenValue${n}`] }]),
      );
      for (const r of dkim) expect(r.HostedZoneId).toEqual({ Ref: zone() });
      const bounce = `${emailMailFromDomain(mailDomain)}.`;
      expect(records('MX')).toEqual([
        expect.objectContaining({
          Name: bounce,
          ResourceRecords: [`10 feedback-smtp.${config.region}.amazonses.com`],
          HostedZoneId: { Ref: zone() },
        }),
      ]);
      const txt = Object.fromEntries(records('TXT').map((r) => [r.Name as string, r.ResourceRecords]));
      expect(txt).toEqual({
        [bounce]: ['"v=spf1 include:amazonses.com ~all"'],
        [`_dmarc.${mailDomain}.`]: ['"v=DMARC1; p=quarantine; adkim=r; aspf=r"'],
      });
    });

    it('bounds stage roles to sending as a stage tenant and counting their own sends', () => {
      template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
        ManagedPolicyName: platformNames.boundaryPolicy,
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Sid: 'StageEmail',
              Action: 'ses:SendEmail',
              Condition: { StringLike: { 'ses:TenantName': '*--*' } },
            }),
            Match.objectLike({
              Sid: 'StageEmailUsage',
              Action: 'dynamodb:UpdateItem',
              Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['mail#*#*'] } },
            }),
          ]),
        }),
      });
    });

    it('lets the control plane manage stage tenants and associate them with the domain', () => {
      template.hasResourceProperties('AWS::IAM::Role', {
        RoleName: platformNames.controlPlaneRole,
        Policies: [
          {
            PolicyName: 'control',
            PolicyDocument: Match.objectLike({
              Statement: Match.arrayWith([
                Match.objectLike({ Sid: 'Email', Action: Match.arrayWith(['ses:CreateTenant']) }),
                Match.objectLike({
                  Sid: 'EmailDomain',
                  Action: ['ses:CreateTenantResourceAssociation', 'ses:DeleteTenantResourceAssociation'],
                }),
              ]),
            }),
          },
        ],
      });
    });

    it('sends sign-up mail from login@ the mail domain through SES', () => {
      const [pool] = Object.values(template.findResources('AWS::Cognito::UserPool')) as Array<{
        Properties: { EmailConfiguration?: unknown };
        DependsOn?: string[];
      }>;
      expect(pool!.Properties.EmailConfiguration).toEqual({
        EmailSendingAccount: 'DEVELOPER',
        From: `"${config.domain}" <login@${mailDomain}>`,
        SourceArn: `arn:aws:ses:${config.region}:${account}:identity/${mailDomain}`,
      });
      // The ARN is a literal, so only this makes the identity come first.
      expect(pool!.DependsOn).toEqual(
        expect.arrayContaining(Object.keys(template.findResources('AWS::SES::EmailIdentity'))),
      );
    });

    it('hands SES’s events about messages, whole, to the worker the deploy lets the rule invoke', () => {
      const rule = logicalId('AWS::Events::Rule', { Name: platformNames.emailEventsRule });
      template.hasResourceProperties('AWS::Events::Rule', {
        Name: platformNames.emailEventsRule,
        // The default bus: the only one SES publishes to.
        EventBusName: Match.absent(),
        EventPattern: {
          source: ['aws.ses'],
          'detail-type': [
            'Email Sent',
            'Email Delivered',
            'Email Delivery Delayed',
            'Email Bounced',
            'Email Complaint Received',
            'Email Rejected',
          ],
        },
        Targets: [
          Match.objectLike({
            Arn: `arn:aws:lambda:${config.region}:${account}:function:platform--prod--worker`,
            InputTransformer: {
              InputPathsMap: { detail: '$.detail' },
              InputTemplate: `{"__platform":"invoke","name":"${EMAIL_EVENT_JOB}","payload":<detail>}`,
            },
            RetryPolicy: { MaximumEventAgeInSeconds: 86_400, MaximumRetryAttempts: 185 },
          }),
        ],
      });
      const outputs = template.toJSON().Outputs as Record<string, { Value: unknown }>;
      expect(outputs[EMAIL_EVENTS_OUTPUT]!.Value).toEqual({ 'Fn::GetAtt': [rule, 'Arn'] });
    });

    it('drops the kept bodies of messages when the console stops listing them, and nothing else', () => {
      const prefix = '_email/';
      expect(names.emailBodyKey('guestbook', 'prod', 'id')).toMatch(new RegExp(`^${prefix}`));
      template.hasResourceProperties('AWS::S3::Bucket', {
        BucketName: platformNames.storageBucket(account, config.region),
        LifecycleConfiguration: {
          Rules: [
            Match.objectLike({ Id: 'abort-multipart', ExpirationInDays: Match.absent() }),
            Match.objectLike({
              Id: 'expire-email-bodies',
              Prefix: prefix,
              ExpirationInDays: EMAIL_MESSAGE_DAYS,
              Status: 'Enabled',
            }),
          ],
        },
      });
    });
  });

  describe('identity', () => {
    const pools = template.findResources('AWS::Cognito::UserPool') as Record<
      string,
      { Properties: Record<string, unknown>; DependsOn?: string[]; DeletionPolicy?: string }
    >;
    const pool = pools.Users0A0EEA89!;

    it('changes the user pool only in place: same resource, same properties CloudFormation keeps', () => {
      // A new logical id, or a change to how users are named, would make a new, empty pool.
      expect(Object.keys(pools)).toEqual(['Users0A0EEA89']);
      expect(pool.DeletionPolicy).toBe('Retain');
      expect(pool.Properties).toMatchObject({
        UserPoolName: platformNames.userPool,
        UsernameAttributes: ['email'],
        UsernameConfiguration: { CaseSensitive: false },
        AutoVerifiedAttributes: ['email'],
        UserPoolTier: 'ESSENTIALS',
        DeletionProtection: 'ACTIVE',
      });
      // An address change waits for the new address's verification.
      expect(pool.Properties.UserAttributeUpdateSettings).toEqual({
        AttributesRequireVerificationBeforeUpdate: ['email'],
      });
      expect(pool.Properties).not.toHaveProperty('AliasAttributes');
      expect(pool.Properties).not.toHaveProperty('Schema');
    });

    it('signs in with a password or a passkey, and an authenticator app as an optional second step', () => {
      expect(pool.Properties).toMatchObject({
        Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } },
        WebAuthnRelyingPartyID: config.loginHost,
        WebAuthnUserVerification: 'required',
        // A user-verified passkey is both steps.
        WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        MfaConfiguration: 'OPTIONAL',
        EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      });
      // No SMS codes, so no SMS role.
      expect(pool.Properties).not.toHaveProperty('SmsConfiguration');
      const roles = Object.values(template.findResources('AWS::IAM::Role'));
      expect(roles.filter((r) => JSON.stringify(r).includes('cognito-idp.amazonaws.com'))).toEqual([]);
    });

    it('adds the mfa claim from a trigger Cognito may invoke before the pool names it', () => {
      const fn = logicalId('AWS::Lambda::Function', { FunctionName: platformNames.tokenClaims });
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: platformNames.tokenClaims,
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        Timeout: 5,
        // Every sign-in and refresh of every app needs it: apps can't take its concurrency.
        ReservedConcurrentExecutions: 20,
      });
      expect(pool.Properties.LambdaConfig).toEqual({
        PreTokenGenerationConfig: { LambdaArn: { 'Fn::GetAtt': [fn, 'Arn'] }, LambdaVersion: 'V2_0' },
      });
      const poolsHere = `arn:aws:cognito-idp:${config.region}:${account}:userpool/*`;
      const invoke = logicalId('AWS::Lambda::Permission', { Principal: 'cognito-idp.amazonaws.com' });
      template.hasResourceProperties('AWS::Lambda::Permission', {
        FunctionName: { 'Fn::GetAtt': [fn, 'Arn'] },
        SourceAccount: account,
        SourceArn: poolsHere,
      });
      // Without it a sign-in between the pool's update and the permission's creation would fail.
      expect(pool.DependsOn).toContain(invoke);
      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: [{ Action: 'cognito-idp:AdminGetUser', Effect: 'Allow', Resource: poolsHere }],
        },
      });
    });
  });

  it('retains everything that holds data or routes traffic', () => {
    const retained = [
      logicalId('AWS::Route53::HostedZone', { Name: `${config.zone}.` }),
      ...Object.keys(template.findResources('AWS::S3::Bucket')),
      ...Object.keys(template.findResources('AWS::DynamoDB::Table')),
      ...Object.keys(template.findResources('AWS::CloudFront::KeyValueStore')),
      ...Object.keys(template.findResources('AWS::Cognito::UserPool')),
      ...Object.keys(template.findResources('Custom::CrossAccountZoneDelegation')),
      ...Object.keys(template.findResources('AWS::AppSync::Api')),
      ...Object.keys(template.findResources('AWS::SES::EmailIdentity')),
    ];
    const resources = template.toJSON().Resources as Record<string, { DeletionPolicy?: string }>;
    expect(retained).toHaveLength(13);
    for (const id of retained) expect(resources[id]?.DeletionPolicy, id).toBe('Retain');
  });

  it('refuses plain HTTP to every bucket', () => {
    const buckets = Object.keys(template.findResources('AWS::S3::Bucket'));
    expect(buckets.length).toBeGreaterThan(0);
    for (const bucket of buckets)
      template.hasResourceProperties('AWS::S3::BucketPolicy', {
        Bucket: { Ref: bucket },
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Action: 's3:*',
              Principal: { AWS: '*' },
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
          ]),
        },
      });
  });

  it('delegates the zone through the role the parent zone account grants', () => {
    template.hasResourceProperties('Custom::CrossAccountZoneDelegation', {
      AssumeRoleArn: delegationRole,
      ParentZoneName: config.domain,
      DelegatedZoneName: config.zone,
      TTL: 172800,
    });
  });

  /** The router on the way in and the headers function on the way out, as every app behavior has. */
  const appAssociations = () => [
    {
      EventType: 'viewer-request',
      FunctionARN: {
        'Fn::GetAtt': [
          logicalId('AWS::CloudFront::Function', { Name: routerFunctionName(config.consoleHost) }),
          'FunctionARN',
        ],
      },
    },
    {
      EventType: 'viewer-response',
      FunctionARN: {
        'Fn::GetAtt': [
          logicalId('AWS::CloudFront::Function', { Name: headersFunctionName() }),
          'FunctionARN',
        ],
      },
    },
  ];
  const appHeadersPolicy = () =>
    logicalId('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({ Name: 'platform-apps' }),
    });

  it('routes every app host through one distribution and the router function', () => {
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        // The apex too, which `hosts` redirects.
        Aliases: [`*.${config.domain}`, config.domain],
        DefaultCacheBehavior: Match.objectLike({
          TargetOriginId: 'sites',
          // Managed-AllViewerExceptHostHeader: Web Function origins reject a forwarded Host.
          OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
          ResponseHeadersPolicyId: { Ref: appHeadersPolicy() },
          FunctionAssociations: appAssociations(),
        }),
        Origins: Match.arrayWith([
          Match.objectLike({ Id: 'sites', OriginAccessControlId: Match.anyValue() }),
        ]),
      }),
    });
  });

  it('gives every response the default headers, and a stage’s own through the headers function', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        Name: 'platform-apps',
        // What core's DEFAULT_RESPONSE_HEADERS say, which the function compares against; a server's own win.
        SecurityHeadersConfig: {
          StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, Override: false },
          ContentTypeOptions: { Override: false },
          ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: false },
          ContentSecurityPolicy: { ContentSecurityPolicy: "frame-ancestors 'self'", Override: false },
        },
      }),
    });
    expect(DEFAULT_RESPONSE_HEADERS).toEqual({
      'strict-transport-security': 'max-age=63072000',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': "frame-ancestors 'self'",
    });
    const routes = logicalId('AWS::CloudFront::KeyValueStore', {});
    template.hasResourceProperties('AWS::CloudFront::Function', {
      Name: headersFunctionName(),
      AutoPublish: true,
      FunctionConfig: Match.objectLike({
        Runtime: 'cloudfront-js-2.0',
        KeyValueStoreAssociations: [{ KeyValueStoreARN: { 'Fn::GetAtt': [routes, 'Arn'] } }],
      }),
    });
    expect(headersFunctionName()).toMatch(/^platform-headers-[0-9a-f]{10}$/);
  });

  it('holds the not-found origin static requests fail over to, which reads only 404 pages', () => {
    const notFound = logicalId('AWS::Lambda::Function', { FunctionName: platformNames.notFoundFunction });
    const sites = logicalId('AWS::S3::Bucket', {
      BucketName: platformNames.sitesBucket(account, config.region),
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        // The router handles its path like any other; the behavior only puts the origin there.
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: NOT_FOUND_PATH,
            TargetOriginId: 'not-found',
            OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
            ResponseHeadersPolicyId: { Ref: appHeadersPolicy() },
            FunctionAssociations: appAssociations(),
          }),
        ]),
        Origins: Match.arrayWith([
          Match.objectLike({ Id: 'not-found', OriginAccessControlId: Match.anyValue() }),
        ]),
      }),
    });
    const url = logicalId('AWS::Lambda::Url', {
      TargetFunctionArn: { 'Fn::GetAtt': [notFound, 'Arn'] },
      AuthType: 'AWS_IAM',
    });
    // CloudFront calls it through the URL, and only this distribution may.
    for (const action of ['lambda:InvokeFunctionUrl', 'lambda:InvokeFunction'])
      template.hasResourceProperties('AWS::Lambda::Permission', {
        Action: action,
        Principal: 'cloudfront.amazonaws.com',
        FunctionName: { 'Fn::GetAtt': [url, 'FunctionArn'] },
      });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          {
            Effect: 'Allow',
            Action: 's3:GetObject',
            Resource: [
              { 'Fn::Join': ['', [{ 'Fn::GetAtt': [sites, 'Arn'] }, '/*/404.html']] },
              { 'Fn::Join': ['', [{ 'Fn::GetAtt': [sites, 'Arn'] }, '/*/__platform/headers.json']] },
            ],
          },
        ],
      },
    });
  });

  it('holds the compile cache builder on the functions’ runtime, which can only write its own logs', () => {
    const builder = logicalId('AWS::Lambda::Function', { FunctionName: COMPILE_CACHE_FUNCTION });
    const resources = (template.toJSON() as { Resources: Record<string, unknown> }).Resources;
    const { Properties: fn } = resources[builder] as {
      Properties: { Role: { 'Fn::GetAtt': [string, string] } };
    };
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: COMPILE_CACHE_FUNCTION,
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Environment: { Variables: { NODE_OPTIONS: Match.stringLikeRegexp('--experimental-vm-modules') } },
    });
    const role = fn.Role['Fn::GetAtt'][0];
    // No managed policies: Lambda's basic execution role would let it write any log group.
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Principal: { Service: 'lambda.amazonaws.com' } })],
      }),
      ManagedPolicyArns: Match.absent(),
    });
    const policies = template.findResources('AWS::IAM::Policy', {
      Properties: { Roles: [{ Ref: role }] },
    });
    const statements = Object.values(policies).flatMap(
      (p) =>
        (p as { Properties: { PolicyDocument: { Statement: Array<{ Action: unknown }> } } }).Properties
          .PolicyDocument.Statement,
    );
    expect(
      statements.flatMap((st) => [st.Action].flat().map(String)).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['logs:CreateLogStream', 'logs:PutLogEvents']);
    const logGroup = logicalId('AWS::Logs::LogGroup', {
      LogGroupName: `/aws/lambda/${COMPILE_CACHE_FUNCTION}`,
    });
    expect(JSON.stringify(statements)).toContain(logGroup);
    // The control plane may invoke it and read its runtime version, nothing more.
    const controlPlane = logicalId('AWS::IAM::Role', { RoleName: platformNames.controlPlaneRole });
    const grants = JSON.stringify(resources[controlPlane]);
    expect(grants).toContain(
      JSON.stringify({
        Action: ['lambda:GetFunctionConfiguration', 'lambda:InvokeFunction'],
        Effect: 'Allow',
        Resource: `arn:aws:lambda:${config.region}:${account}:function:${COMPILE_CACHE_FUNCTION}`,
        Sid: 'CompileCache',
      }),
    );
  });

  it('names the router after its code, so new code arrives with the origins it needs', () => {
    expect(routerFunctionName(config.consoleHost)).toMatch(/^platform-router-[0-9a-f]{10}$/);
    expect(routerFunctionName(config.consoleHost)).toBe(routerFunctionName(config.consoleHost));
  });

  it('issues every certificate with a P-384 key', () => {
    template.resourceCountIs('AWS::CertificateManager::Certificate', 2);
    template.resourcePropertiesCountIs(
      'AWS::CertificateManager::Certificate',
      { KeyAlgorithm: 'EC_secp384r1' },
      2,
    );
  });

  it('puts the apex on the certificate and the distribution only when `hosts` names it', () => {
    template.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: `*.${config.domain}`,
      SubjectAlternativeNames: [config.domain],
    });
    const { [config.domain]: _apex, ...rest } = config.hosts ?? {};
    const without = synth({ config: { ...config, hosts: rest } });
    without.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: `*.${config.domain}`,
      SubjectAlternativeNames: Match.absent(),
    });
    without.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({ Aliases: [`*.${config.domain}`] }),
    });
  });

  it('serves public stores from the storage bucket’s public root, and only there', () => {
    const router = logicalId('AWS::CloudFront::Function', { Name: routerFunctionName(config.consoleHost) });
    const storage = logicalId('AWS::S3::Bucket', {
      BucketName: platformNames.storageBucket(account, config.region),
    });
    const headers = logicalId('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({ Name: 'platform-storage' }),
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: '/__platform/storage/*',
            TargetOriginId: 'storage',
            AllowedMethods: ['GET', 'HEAD'],
            Compress: true,
            ResponseHeadersPolicyId: { Ref: headers },
            OriginRequestPolicyId: Match.absent(),
            FunctionAssociations: [
              { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': [router, 'FunctionARN'] } },
            ],
          }),
        ]),
        Origins: Match.arrayWith([
          Match.objectLike({
            Id: 'storage',
            DomainName: { 'Fn::GetAtt': [storage, 'RegionalDomainName'] },
            OriginPath: '/_public',
            OriginAccessControlId: Match.anyValue(),
            S3OriginConfig: { OriginAccessIdentity: '' },
          }),
        ]),
      }),
    });
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: {
          ContentTypeOptions: { Override: true },
          ContentSecurityPolicy: { ContentSecurityPolicy: "script-src 'none'", Override: true },
          StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, Override: true },
        },
        CustomHeadersConfig: { Items: [{ Header: 'Cache-Control', Value: 'no-cache', Override: false }] },
        // What wrote a file, and its deployment, are the console's to say.
        RemoveHeadersConfig: {
          Items: [{ Header: 'x-amz-meta-plat-by' }, { Header: 'x-amz-meta-plat-rev' }],
        },
      }),
    });

    // The distribution reads the public root, and lists only it, so a missing file is a 404.
    const policy = Object.values(
      template.findResources('AWS::S3::BucketPolicy', { Properties: { Bucket: { Ref: storage } } }),
    );
    expect(policy).toHaveLength(1);
    const statements = (
      policy[0] as { Properties: { PolicyDocument: { Statement: Array<Record<string, unknown>> } } }
    ).Properties.PolicyDocument.Statement;
    const edge = statements.filter(
      (st) => (st.Principal as { Service?: string } | undefined)?.Service === 'cloudfront.amazonaws.com',
    );
    expect(edge.map((st) => [st.Action, st.Resource])).toEqual([
      ['s3:GetObject', { 'Fn::Join': ['', [{ 'Fn::GetAtt': [storage, 'Arn'] }, '/_public/*']] }],
      ['s3:ListBucket', { 'Fn::GetAtt': [storage, 'Arn'] }],
    ]);
    for (const st of edge)
      expect(Object.keys((st.Condition as { StringEquals: object }).StringEquals)).toEqual(['AWS:SourceArn']);
    expect(edge[1]?.Condition).toMatchObject({ StringLike: { 's3:prefix': ['_public/*'] } });
  });

  it('delivers the router’s access log to the telemetry processor’s log group', () => {
    const distribution = logicalId('AWS::CloudFront::Distribution', {});
    const group = logicalId('AWS::Logs::LogGroup', { LogGroupName: platformNames.edgeLogGroup });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: platformNames.edgeLogGroup,
      RetentionInDays: 1,
    });
    template.hasResourceProperties('AWS::Logs::DeliverySource', {
      Name: platformNames.edgeLogDelivery,
      LogType: 'ACCESS_LOGS',
      ResourceArn: Match.objectLike({
        'Fn::Join': Match.arrayWith([Match.arrayWith([{ Ref: distribution }])]),
      }),
    });
    const destination = logicalId('AWS::Logs::DeliveryDestination', {
      Name: platformNames.edgeLogDelivery,
      DeliveryDestinationType: 'CWL',
      DestinationResourceArn: { 'Fn::GetAtt': [group, 'Arn'] },
      OutputFormat: 'json',
    });
    // The fields the processor reads, and never the client's address.
    template.hasResourceProperties('AWS::Logs::Delivery', {
      DeliverySourceName: platformNames.edgeLogDelivery,
      DeliveryDestinationArn: { 'Fn::GetAtt': [destination, 'Arn'] },
      RecordFields: [...EDGE_LOG_FIELDS],
    });
    expect(EDGE_LOG_FIELDS).not.toContain('c-ip');
    const policy = template.findResources('AWS::Logs::ResourcePolicy', {
      Properties: { PolicyName: platformNames.edgeLogDelivery },
    });
    expect(JSON.stringify(policy)).toContain('delivery.logs.amazonaws.com');
    expect(JSON.stringify(policy)).toContain(`{"Fn::GetAtt":["${group}","Arn"]},":log-stream:*`);
  });

  describe('telemetry', () => {
    const bucket = () =>
      logicalId('AWS::S3::Bucket', { BucketName: platformNames.telemetryBucket(account, config.region) });
    const stream = () =>
      logicalId('AWS::KinesisFirehose::DeliveryStream', {
        DeliveryStreamName: platformNames.telemetryStream,
      });
    const objects = (prefix: string) => ({
      'Fn::Join': ['', [{ 'Fn::GetAtt': [bucket(), 'Arn'] }, `/${prefix}*`]],
    });
    /** The statements of the policies attached to a role. */
    const statementsOf = (role: string) =>
      Object.values(
        template.findResources('AWS::IAM::Policy', {
          Properties: { Roles: Match.arrayWith([{ Ref: role }]) },
        }),
      ).flatMap(
        (p) =>
          (p as { Properties: { PolicyDocument: { Statement: unknown[] } } }).Properties.PolicyDocument
            .Statement,
      );

    it('buffers both subscriptions’ lines for a minute into one object each, as CloudWatch Logs gzipped them', () => {
      template.hasResourceProperties('AWS::KinesisFirehose::DeliveryStream', {
        DeliveryStreamName: platformNames.telemetryStream,
        DeliveryStreamType: 'DirectPut',
        ExtendedS3DestinationConfiguration: Match.objectLike({
          BucketARN: { 'Fn::GetAtt': [bucket(), 'Arn'] },
          Prefix: 'batches/!{timestamp:yyyy/MM/dd}/',
          ErrorOutputPrefix: 'failed/!{firehose:error-output-type}/!{timestamp:yyyy/MM/dd}/',
          BufferingHints: { IntervalInSeconds: TELEMETRY_BUFFER_SECONDS, SizeInMBs: 4 },
          CompressionFormat: 'UNCOMPRESSED',
          CloudWatchLoggingOptions: Match.objectLike({ Enabled: true }),
          // No transformation, conversion or partitioning: those bill by the GB.
          ProcessingConfiguration: Match.absent(),
          DataFormatConversionConfiguration: Match.absent(),
          DynamicPartitioningConfiguration: Match.absent(),
        }),
      });
      expect(TELEMETRY_BUFFER_SECONDS).toBe(60);
    });

    it('lets Firehose write only buffers and failed records, and its own error log', () => {
      const role = logicalId('AWS::IAM::Role', {
        AssumeRolePolicyDocument: Match.objectLike({
          Statement: [
            Match.objectLike({
              Principal: { Service: 'firehose.amazonaws.com' },
              Condition: { StringEquals: { 'sts:ExternalId': account } },
            }),
          ],
        }),
      });
      const statements = statementsOf(role);
      expect(statements).toEqual([
        {
          Effect: 'Allow',
          Action: ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'],
          Resource: { 'Fn::GetAtt': [bucket(), 'Arn'] },
        },
        {
          Effect: 'Allow',
          Action: ['s3:AbortMultipartUpload', 's3:GetObject', 's3:PutObject'],
          Resource: [objects('batches/'), objects('failed/')],
        },
        expect.objectContaining({ Effect: 'Allow', Action: 'logs:PutLogEvents' }),
      ]);
      // It writes the stream's role check first.
      const resources = template.toJSON().Resources as Record<string, { DependsOn?: string[] }>;
      expect(resources[stream()]!.DependsOn).toEqual(expect.arrayContaining([role]));
    });

    it('lets CloudWatch Logs put records into the stream and nothing else, from this account’s log groups', () => {
      const role = logicalId('AWS::IAM::Role', { RoleName: platformNames.telemetryLogsRole });
      template.hasResourceProperties('AWS::IAM::Role', {
        RoleName: platformNames.telemetryLogsRole,
        AssumeRolePolicyDocument: Match.objectLike({
          Statement: [
            Match.objectLike({
              Principal: { Service: 'logs.amazonaws.com' },
              Condition: { StringLike: { 'aws:SourceArn': `arn:aws:logs:${config.region}:${account}:*` } },
            }),
          ],
        }),
      });
      expect(statementsOf(role)).toEqual([
        {
          Effect: 'Allow',
          Action: ['firehose:PutRecord', 'firehose:PutRecordBatch'],
          Resource: { 'Fn::GetAtt': [stream(), 'Arn'] },
        },
      ]);
    });

    it('keeps buffers private for as long as a dead letter, and tells EventBridge of each without a custom resource', () => {
      template.hasResourceProperties('AWS::S3::Bucket', {
        BucketName: platformNames.telemetryBucket(account, config.region),
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
        LifecycleConfiguration: {
          Rules: [Match.objectLike({ ExpirationInDays: TELEMETRY_BATCH_RETENTION_DAYS, Status: 'Enabled' })],
        },
      });
      expect(TELEMETRY_BATCH_RETENTION_DAYS).toBe(14);
      template.resourceCountIs('Custom::S3BucketNotifications', 0);
    });

    it('runs the worker’s telemetry job on each buffer, naming its bucket and key', () => {
      template.hasResourceProperties('AWS::Events::Rule', {
        Name: platformNames.telemetryStream,
        EventPattern: {
          source: ['aws.s3'],
          'detail-type': ['Object Created'],
          detail: { bucket: { name: [{ Ref: bucket() }] }, object: { key: [{ prefix: 'batches/' }] } },
        },
        Targets: [
          Match.objectLike({
            Arn: `arn:aws:lambda:${config.region}:${account}:function:platform--prod--worker`,
            InputTransformer: {
              InputPathsMap: {
                'detail-bucket-name': '$.detail.bucket.name',
                'detail-object-key': '$.detail.object.key',
              },
              InputTemplate: `{"__platform":"invoke","name":"${TELEMETRY_BATCH_JOB}","payload":{"bucket":<detail-bucket-name>,"key":<detail-object-key>}}`,
            },
            RetryPolicy: { MaximumEventAgeInSeconds: 86_400, MaximumRetryAttempts: 185 },
          }),
        ],
      });
    });

    it('lets the control plane read buffers, and names what the deploy points the subscriptions at', () => {
      const role = logicalId('AWS::IAM::Role', { RoleName: platformNames.controlPlaneRole });
      expect(statementsOf(role)).toEqual([
        { Effect: 'Allow', Action: 's3:GetObject', Resource: objects('batches/') },
        { Effect: 'Allow', Action: 's3:ListBucket', Resource: { 'Fn::GetAtt': [bucket(), 'Arn'] } },
      ]);
      const outputs = template.toJSON().Outputs as Record<string, { Value: unknown }>;
      expect(outputs[TELEMETRY_OUTPUTS.stream]!.Value).toEqual({ 'Fn::GetAtt': [stream(), 'Arn'] });
      expect(outputs[TELEMETRY_OUTPUTS.logsRole]!.Value).toEqual({
        'Fn::GetAtt': [logicalId('AWS::IAM::Role', { RoleName: platformNames.telemetryLogsRole }), 'Arn'],
      });
      expect(outputs[TELEMETRY_OUTPUTS.trigger]!.Value).toEqual({
        'Fn::GetAtt': [logicalId('AWS::Events::Rule', { Name: platformNames.telemetryStream }), 'Arn'],
      });
    });
  });

  describe('edge floor', () => {
    const distribution = () => logicalId('AWS::CloudFront::Distribution', {});
    const worker = `arn:aws:lambda:${config.region}:${account}:function:platform--prod--worker`;

    it('leaves the web ACL to the control plane, which attaches it only while the floor is on', () => {
      template.resourceCountIs('AWS::WAFv2::WebACL', 0);
      template.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({ WebACLId: Match.absent() }),
      });
    });

    it('goes off when the router serves edgeFloorAt requests in a minute', () => {
      expect(config.limits.edgeFloorAt).toBe(1000);
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: platformNames.edgeFloorAlarm,
        Namespace: 'AWS/CloudFront',
        MetricName: 'Requests',
        Dimensions: Match.arrayWith([
          { Name: 'DistributionId', Value: { Ref: distribution() } },
          { Name: 'Region', Value: 'Global' },
        ]),
        Statistic: 'Sum',
        Period: 60,
        Threshold: 1000,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        EvaluationPeriods: 1,
        DatapointsToAlarm: 1,
        TreatMissingData: 'notBreaching',
        // State changes reach EventBridge without an action.
        AlarmActions: Match.absent(),
      });
    });

    it('runs the control plane worker’s edge-floor job when it goes off', () => {
      const alarm = logicalId('AWS::CloudWatch::Alarm', { AlarmName: platformNames.edgeFloorAlarm });
      template.hasResourceProperties('AWS::Events::Rule', {
        Name: platformNames.edgeFloorAlarm,
        EventPattern: {
          source: ['aws.cloudwatch'],
          'detail-type': ['CloudWatch Alarm State Change'],
          resources: [{ 'Fn::GetAtt': [alarm, 'Arn'] }],
          detail: { state: { value: ['ALARM'] } },
        },
        Targets: [
          Match.objectLike({
            Arn: worker,
            Input: JSON.stringify({ __platform: 'invoke', name: EDGE_FLOOR_JOB, payload: {} }),
            RetryPolicy: { MaximumEventAgeInSeconds: 900 },
          }),
        ],
      });
      // The worker is deployed after this stack, which grants it nothing (src/deploy.ts does).
      expect(
        template.findResources('AWS::Lambda::Permission', {
          Properties: { Principal: 'events.amazonaws.com' },
        }),
      ).toEqual({});
    });

    it('lets the control plane run the web ACL on the router, and names the alarm in the runtime config', () => {
      const policy = template.findResources('AWS::IAM::Role', {
        Properties: { RoleName: platformNames.controlPlaneRole },
      });
      const statements = (
        Object.values(policy)[0] as {
          Properties: { Policies: Array<{ PolicyDocument: { Statement: Array<Record<string, unknown>> } }> };
        }
      ).Properties.Policies[0]!.PolicyDocument.Statement;
      expect(statements.find((st) => st.Sid === 'EdgeFloorDistribution')).toEqual({
        Sid: 'EdgeFloorDistribution',
        Effect: 'Allow',
        Action: ['cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution'],
        Resource: {
          'Fn::Join': ['', [`arn:aws:cloudfront::${account}:distribution/`, { Ref: distribution() }]],
        },
      });
      const runtime = JSON.stringify(
        template.findResources('AWS::SSM::Parameter', {
          Properties: { Name: platformNames.runtimeConfigParameter },
        }),
      );
      const alarm = logicalId('AWS::CloudWatch::Alarm', { AlarmName: platformNames.edgeFloorAlarm });
      const rule = logicalId('AWS::Events::Rule', { Name: platformNames.edgeFloorAlarm });
      expect(runtime).toContain('"edgeFloor\\":{\\"alarmArn\\":\\"');
      expect(runtime).toContain(`{"Fn::GetAtt":["${alarm}","Arn"]}`);
      expect(runtime).toContain(`{"Fn::GetAtt":["${rule}","Arn"]}`);
      expect(runtime).not.toContain('edgeWebAclArn');
    });

    it('has no alarm or trigger without the setting, and still lets a floor left on be taken down', () => {
      const { edgeRequestsPerMinute: _, edgeFloorAt: __, ...limits } = config.limits;
      const bare = synth({ config: { ...config, limits } });
      bare.resourceCountIs('AWS::CloudWatch::Alarm', 0);
      // The telemetry buffers' trigger and SES's events' are the only rules left.
      const rules = Object.values(bare.findResources('AWS::Events::Rule')) as Array<{
        Properties: { Name: string };
      }>;
      expect(rules.map((r) => r.Properties.Name).toSorted()).toEqual([
        platformNames.emailEventsRule,
        platformNames.telemetryStream,
      ]);
      expect(JSON.stringify(bare.toJSON())).not.toContain('"edgeFloor\\"');
      bare.hasResourceProperties('AWS::IAM::Role', {
        RoleName: platformNames.controlPlaneRole,
        Policies: [
          Match.objectLike({
            PolicyDocument: Match.objectLike({
              Statement: Match.arrayWith([Match.objectLike({ Sid: 'EdgeFloorWebAcl' })]),
            }),
          }),
        ],
      });
    });
  });

  it('keys the router cache on the platform host header', () => {
    template.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: Match.objectLike({
        Name: 'platform-default',
        DefaultTTL: 0,
        ParametersInCacheKeyAndForwardedToOrigin: Match.objectLike({
          HeadersConfig: { HeaderBehavior: 'whitelist', Headers: ['x-platform-host', 'authorization'] },
        }),
      }),
    });
  });

  it('aliases the edge, console and login hosts', () => {
    for (const host of [config.edgeHost, config.consoleHost, config.loginHost])
      for (const Type of ['A', 'AAAA'])
        template.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${host}.`, Type });
  });

  it('pins CI trust to the main branch of the platform repo, in both OIDC subject formats', () => {
    const { owner, repo, ownerId, repoId } = config.github;
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: platformNames.ciRole,
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub': [
                  `repo:${owner}/${repo}:ref:refs/heads/main`,
                  `repo:${owner}@${ownerId}/${repo}@${repoId}:ref:refs/heads/main`,
                ],
              },
            },
          }),
        ],
      },
    });
  });

  it('lets the control plane publish alerts', () => {
    const topic = logicalId('AWS::SNS::Topic', { TopicName: platformNames.alertsTopic });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: platformNames.controlPlaneRole,
      Policies: [
        {
          PolicyName: 'control',
          PolicyDocument: Match.objectLike({
            Statement: Match.arrayWith([
              { Sid: 'Alerts', Effect: 'Allow', Action: 'sns:Publish', Resource: { Ref: topic } },
            ]),
          }),
        },
      ],
    });
  });

  it('publishes the runtime config, including the control plane worker deployed after it', () => {
    const id = logicalId('AWS::SSM::Parameter', { Name: platformNames.runtimeConfigParameter });
    const resources = template.toJSON().Resources as Record<
      string,
      { Properties: { Value: { 'Fn::Join': [string, unknown[]] } } }
    >;
    const value = resources[id]!.Properties.Value;
    const parts = value['Fn::Join'][1];
    const literal = parts.filter((p) => typeof p === 'string').join('');
    for (const key of ['artifactsBucket', 'kvsArn', 'distributionArn', 'userPoolId', 'boundaryPolicyArn'])
      expect(literal).toContain(`"${key}":"`);
    expect(literal).toContain('"realtime":{"apiId":"');
    const api = logicalId('AWS::AppSync::Api', { Name: platformNames.realtimeApi });
    for (const attr of ['ApiId', 'Dns.Http', 'Dns.Realtime'])
      expect(parts).toContainEqual({ 'Fn::GetAtt': [api, attr] });
    expect(literal).toContain(`"email":{"domain":"${mailDomain}","identityArn":"arn:`);
    expect(parts).toContainEqual({
      Ref: logicalId('AWS::SES::EmailIdentity', { EmailIdentity: mailDomain }),
    });
    expect(literal).toContain(
      `"telemetryFunctionArn":"arn:aws:lambda:${config.region}:${account}:function:platform--prod--worker"`,
    );
    expect(literal).toContain('"analytics":{"replayBucket":"');
  });

  it('subscribes the alert email only when one is given', () => {
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });
    synth().resourceCountIs('AWS::SNS::Subscription', 0);
  });
});

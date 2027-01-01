import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ANALYTICS_RETENTION_DAYS,
  cognitoIssuer,
  EDGE_FLOOR_JOB,
  EDGE_LOG_FIELDS,
  EMAIL_BODY_ROOT,
  EMAIL_DMARC_RECORD,
  EMAIL_EVENT_JOB,
  EMAIL_LOGIN_LOCAL_PART,
  EMAIL_MESSAGE_DAYS,
  EMAIL_SPF_RECORD,
  emailDomain,
  emailFeedbackHost,
  emailMailFromDomain,
  HOST_HEADER,
  NOT_FOUND_FILE,
  NOT_FOUND_ORIGIN_ID,
  NOT_FOUND_PATH,
  names,
  PUBLIC_STORAGE_ROOT,
  type PlatformConfig,
  type PlatformRuntimeConfig,
  PROD_STAGE,
  platformNames,
  REALTIME_TOKEN_PATTERN,
  REPLAY_RETENTION_DAYS,
  REPLAY_SESSIONS_PER_DAY,
  SITES_ORIGIN_ID,
  OBJECT_META_HEADERS,
  STORAGE_DEFAULT_CACHE_CONTROL,
  STORAGE_PATH,
  STORAGE_RESPONSE_HEADERS,
  TELEMETRY_BATCH_JOB,
  TELEMETRY_BATCH_PREFIX,
  TELEMETRY_BATCH_RETENTION_DAYS,
  TELEMETRY_BUFFER_SECONDS,
  TELEMETRY_FAILED_PREFIX,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { DEFAULT_RESPONSE_HEADERS, HEADERS_FILE } from '@ericminassian/platform-core/headers';
import { buildHeadersFunctionCode, HEADERS_FUNCTION } from '@ericminassian/platform-core/headers-function';
import { platformTags, policies } from '@ericminassian/platform-engine';
import { INGEST_ENV } from '@ericminassian/platform-engine/analytics';
import { COMPILE_CACHE_FUNCTION } from '@ericminassian/platform-engine/compile-cache';
import {
  ArnFormat,
  aws_certificatemanager as acm,
  aws_appsync as appsync,
  CfnOutput,
  aws_cloudfront as cloudfront,
  aws_cloudwatch as cloudwatch,
  aws_cognito as cognito,
  Duration,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_iam as iam,
  aws_kinesisfirehose as firehose,
  aws_lambda as lambda,
  aws_logs as logs,
  RemovalPolicy,
  aws_route53 as route53,
  Stack,
  type StackProps,
  aws_s3 as s3,
  aws_ses as ses,
  aws_sns as sns,
  aws_ssm as ssm,
  Tags,
} from 'aws-cdk-lib';
import { FunctionUrlOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { CloudFrontTarget, UserPoolDomainTarget } from 'aws-cdk-lib/aws-route53-targets';
import type { Construct, IConstruct } from 'constructs';
import { routerFunctionCode } from './router-code.ts';

export const FOUNDATION_STACK = 'platform-foundation';
/** The stack output holding the analytics ingest's function URL. */
export const ANALYTICS_URL_OUTPUT = 'AnalyticsUrl';
/**
 * The stack outputs the deploy points the log subscriptions with: the telemetry stream, the role
 * CloudWatch Logs puts records with, and the rule whose invocations of the worker it permits.
 */
export const TELEMETRY_OUTPUTS = {
  stream: 'TelemetryStreamArn',
  logsRole: 'TelemetryLogsRoleArn',
  trigger: 'TelemetryTriggerArn',
} as const;
/** The stack output holding the rule that hands SES's events about messages to the worker. */
export const EMAIL_EVENTS_OUTPUT = 'EmailEventsRuleArn';
/** The control plane is deployed by the engine as an ordinary app, after this stack. */
export const CONTROL_PLANE_APP = platformNames.controlPlaneApp;

export interface FoundationStackProps extends StackProps {
  config: PlatformConfig;
  /**
   * Role in the root zone's account that may UPSERT/DELETE only this zone's
   * NS record (github.com/eric-minassian/aws).
   */
  dnsDelegationRoleArn: string;
  /** Subscribed to the alerts topic. Unset means no subscription. */
  alertEmail?: string;
}

/**
 * The platform's shared resources. Everything per app or per stage is created
 * by the engine, never here, so this stack stays a small, fixed set.
 *
 * Resources keep the names in `platformNames` (core): the engine, the control
 * plane and `plat dev` address them by name, and the stack adopted resources
 * the engine had created under those names. The zone, buckets, tables, route
 * store and user pool hold state that can't be recreated, so they're retained
 * if they ever leave the stack.
 */
export class FoundationStack extends Stack {
  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, {
      description:
        'Platform shared resources: DNS, certificates, edge router, buckets, tables, Cognito, realtime, email, IAM',
      terminationProtection: true,
      ...props,
    });
    const { config } = props;
    tag(this, 'foundation');

    // ---------------------------------------------------------------- DNS
    const zone = new route53.PublicHostedZone(this, 'Zone', {
      zoneName: config.zone,
      comment: `Platform zone, delegated from ${config.domain}`,
    });
    zone.applyRemovalPolicy(RemovalPolicy.RETAIN);
    tag(zone, 'dns');
    const delegation = new route53.CrossAccountZoneDelegationRecord(this, 'ZoneDelegation', {
      delegatedZone: zone,
      parentHostedZoneName: config.domain,
      delegationRole: iam.Role.fromRoleArn(this, 'ParentZoneDelegationRole', props.dnsDelegationRoleArn),
      ttl: Duration.days(2),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    tag(delegation, 'dns');

    // ------------------------------------------------------- certificates
    // P-384 keys: the strongest ACM issues, signed by a P-384 intermediate under
    // Amazon Root CA 4, which meets NSA's interim (CNSA 1.0) bar until public
    // CAs issue post-quantum certificates. RSA-2048 leaves come from RSA-2048
    // intermediates. A new key algorithm replaces the certificate; a
    // replacement reuses the validation record already in place.
    const keyAlgorithm = acm.KeyAlgorithm.EC_SECP384R1;
    // Cognito's managed login on login.<zone>; validated in the zone above.
    const zoneCertificate = new acm.Certificate(this, 'ZoneCertificate', {
      domainName: config.zone,
      subjectAlternativeNames: [`*.${config.zone}`],
      keyAlgorithm,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    tag(zoneCertificate, 'edge');
    // Every app host, and the apex when `hosts` names it. Its validation CNAME
    // lives in the root zone, which this account can't write: on a first
    // deploy the stack waits until the record is added in
    // github.com/eric-minassian/aws (docs/SETUP.md). The apex validates with
    // the same record as the wildcard.
    const servesApex = Boolean(config.hosts?.[config.domain]);
    const edgeCertificate = new acm.Certificate(this, 'EdgeCertificate', {
      domainName: `*.${config.domain}`,
      ...(servesApex ? { subjectAlternativeNames: [config.domain] } : {}),
      keyAlgorithm,
      validation: acm.CertificateValidation.fromDns(),
    });
    tag(edgeCertificate, 'edge');

    // ------------------------------------------------------------ buckets
    const artifacts = new s3.Bucket(this, 'ArtifactsBucket', {
      bucketName: platformNames.artifactsBucket(this.account, this.region),
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [
        {
          id: 'expire-old-artifacts',
          expiration: Duration.days(90),
          noncurrentVersionExpiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(2),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Lambda Web Functions fetch revision code with the Lambda service
    // principal (not the caller's credentials), so it needs read access to
    // build artifacts. Scoped to this account's functions.
    artifacts.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'LambdaWebFunctionCode',
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [artifacts.arnForObjects('*')],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    tag(artifacts, 'artifacts');

    // Static files of every deployment; only the router distribution reads it (OAC).
    const sites = new s3.Bucket(this, 'SitesBucket', {
      bucketName: platformNames.sitesBucket(this.account, this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    tag(sites, 'sites');

    // App file storage; browsers upload with presigned URLs from app hosts.
    const storage = new s3.Bucket(this, 'StorageBucket', {
      bucketName: platformNames.storageBucket(this.account, this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      cors: [
        {
          allowedOrigins: [`https://*.${config.domain}`],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.PUT, s3.HttpMethods.POST, s3.HttpMethods.HEAD],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        { id: 'abort-multipart', abortIncompleteMultipartUploadAfter: Duration.days(2) },
        // The bodies of what apps sent (`email.keepBodies`), as long as the console lists the messages.
        {
          id: 'expire-email-bodies',
          prefix: EMAIL_BODY_ROOT,
          expiration: Duration.days(EMAIL_MESSAGE_DAYS),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    tag(storage, 'storage');

    // Session replay chunks (browser analytics), written by the ingest below and read by the
    // console's player through presigned URLs; deleted after REPLAY_RETENTION_DAYS.
    const replays = new s3.Bucket(this, 'ReplayBucket', {
      bucketName: platformNames.replayBucket(this.account, this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      cors: [
        {
          allowedOrigins: [`https://${config.consoleHost}`],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedHeaders: ['*'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        {
          id: 'expire-replays',
          expiration: Duration.days(REPLAY_RETENTION_DAYS),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    tag(replays, 'analytics');

    // ------------------------------------------------------------- tables
    // Apps, stages and deployments (layout in services/control-plane/src/records.ts).
    const state = new dynamodb.Table(this, 'StateTable', {
      tableName: platformNames.stateTable,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    state.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });
    tag(state, 'state');

    // Telemetry rollups and error groups; rows expire through TTL. Provisioned at DynamoDB's
    // always-free 25 write and 25 read units (this is the account's only provisioned table):
    // rollup writes were ~87% of the account's on-demand write bill. Measured November 2026, the
    // busiest 5 minutes used 2,188 write and 473 read units of the 7,500 each that 25/s allows,
    // before the burst bucket (300 s of unused units) that a console page's rollup reads (a few
    // hundred units) draw on; writers retry throttles (services/control-plane/src/aws.ts, the
    // analytics ingest). Far past a million page views a month this needs on-demand again.
    const telemetry = new dynamodb.Table(this, 'TelemetryTable', {
      tableName: platformNames.telemetryTable,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      writeCapacity: 25,
      readCapacity: 25,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // CDK leaves BillingMode out for PROVISIONED (the default), and CloudFormation reads a missing
    // BillingMode as "unchanged", so a table that was PAY_PER_REQUEST refuses the throughput.
    (telemetry.node.defaultChild as dynamodb.CfnTable).billingMode = 'PROVISIONED';
    tag(telemetry, 'telemetry');

    // ---------------------------------------------------------- edge router
    // host → route record; deploys and rollbacks write it, so it holds live
    // routing state. (ASCII comment: `cdk diff` can't compare non-ASCII values.)
    const routes = new cloudfront.KeyValueStore(this, 'Routes', {
      keyValueStoreName: platformNames.keyValueStore,
      comment: 'host -> route records',
    });
    routes.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const router = new cloudfront.Function(this, 'Router', {
      functionName: routerFunctionName(config.consoleHost),
      comment: 'platform router',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: routes,
      code: cloudfront.FunctionCode.fromInline(
        routerFunctionCode({ kvsId: routes.keyValueStoreId, consoleHost: config.consoleHost }),
      ),
      autoPublish: true,
    });
    const sitesAccess = new cloudfront.S3OriginAccessControl(this, 'SitesOriginAccess', {
      originAccessControlName: 'platform-sites',
      signing: cloudfront.Signing.SIGV4_ALWAYS,
    });
    // Origins decide caching; the platform host header keeps hosts' responses apart.
    const cachePolicy = new cloudfront.CachePolicy(this, 'RouterCachePolicy', {
      cachePolicyName: 'platform-default',
      comment: 'platform router: origin-controlled caching, per-host keys',
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.seconds(0),
      maxTtl: Duration.days(365),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList(HOST_HEADER, 'authorization'),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    // Public stores (`STORAGE_PATH`): the storage bucket under its public
    // root, which is all this distribution may read of it (bucket policy
    // below), with headers that keep an uploaded HTML or SVG file from running
    // script on the app's origin. A file without its own Cache-Control gets
    // one that makes browsers revalidate; the edge itself caches it for the
    // cache policy's default TTL (none).
    const storageAccess = new cloudfront.S3OriginAccessControl(this, 'StorageOriginAccess', {
      originAccessControlName: 'platform-storage',
      signing: cloudfront.Signing.SIGV4_ALWAYS,
    });
    const storageHeaders = new cloudfront.ResponseHeadersPolicy(this, 'StorageHeaders', {
      responseHeadersPolicyName: 'platform-storage',
      comment: 'platform public stores: nosniff, no scripts, revalidate by default',
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy: STORAGE_RESPONSE_HEADERS['content-security-policy'],
          override: true,
        },
        strictTransportSecurity: { accessControlMaxAge: HSTS_MAX_AGE, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: 'Cache-Control', value: STORAGE_DEFAULT_CACHE_CONTROL, override: false }],
      },
      removeHeaders: OBJECT_META_HEADERS,
    });

    // Response headers (`web.headers`, core headers.ts) on every other behavior. This policy adds the
    // defaults to every response, errors and the router's own answers included, unless the origin
    // sent its own (a server's); the viewer-response function then puts a stage's own headers in
    // their place, reading them from the route store next to its route. CloudFront runs that
    // function only on responses under 400, so the not-found origin and the SDK's server wrapper
    // apply a stage's headers to their 4xx and 5xx themselves.
    const appHeaders = new cloudfront.ResponseHeadersPolicy(this, 'AppHeaders', {
      responseHeadersPolicyName: 'platform-apps',
      comment: "platform apps: HSTS, nosniff, referrer policy, frame-ancestors 'self' (servers' own win)",
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: HSTS_MAX_AGE, override: false },
        contentTypeOptions: { override: false },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: false,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy: DEFAULT_RESPONSE_HEADERS['content-security-policy']!,
          override: false,
        },
      },
    });
    const headers = new cloudfront.Function(this, 'Headers', {
      functionName: headersFunctionName(),
      comment: 'platform response headers',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: routes,
      code: cloudfront.FunctionCode.fromInline(buildHeadersFunctionCode({ kvsId: routes.keyValueStoreId })),
      autoPublish: true,
    });
    const appFunctions = [
      { function: router, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      { function: headers, eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE },
    ];

    // The not-found origin, the second of each static request's origin group
    // (the router makes it with `createRequestOriginGroup`): a file the build
    // doesn't have gets the build's 404 page (src/not-found.ts), with its
    // deployment's response headers. It runs only for those misses, and reads
    // only those two files.
    const notFoundLogs = new logs.LogGroup(this, 'NotFoundLogs', {
      logGroupName: `/aws/lambda/${platformNames.notFoundFunction}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const notFound = new NodejsFunction(this, 'NotFound', {
      functionName: platformNames.notFoundFunction,
      description: "Serves a static build's 404 page for the files it doesn't have",
      entry: fileURLToPath(new URL('./not-found.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      // It reads one small object.
      memorySize: 256,
      timeout: Duration.seconds(5),
      logGroup: notFoundLogs,
      // WARN drops Lambda's START/END/REPORT lines, as the engine does for apps' functions: these
      // handlers log nothing of their own, so those lines were all their (billed) log volume.
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      environment: { SITES_BUCKET: sites.bucketName },
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        minify: true,
        // The Node.js runtime ships the AWS SDK v3.
        externalModules: ['@aws-sdk/*'],
      },
    });
    notFound.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [sites.arnForObjects(`*/${NOT_FOUND_FILE}`), sites.arnForObjects(`*/${HEADERS_FILE}`)],
      }),
    );
    tag(notFound, 'edge');
    const notFoundUrl = notFound.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // One distribution for every app. The router function serves static files
    // from the sites bucket or switches the origin to the stage's Web Function.
    // No web ACL: the control plane attaches the edge floor's only while it's on
    // (below). A deploy of this stack writes the whole distribution config, and
    // its drift-reverting change sets undo changes made outside it, so a deploy
    // during a flood takes the floor off; the control plane's 5-minute watchdog
    // puts it back.
    const distribution = new cloudfront.Distribution(this, 'Edge', {
      comment: 'platform-edge',
      domainNames: [`*.${config.domain}`, ...(servesApex ? [config.domain] : [])],
      certificate: edgeCertificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableIpv6: true,
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(sites, {
          originId: SITES_ORIGIN_ID,
          originAccessControl: sitesAccess,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
        compress: true,
        cachePolicy,
        // Web Function origins reject a forwarded Host header.
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        responseHeadersPolicy: appHeaders,
        functionAssociations: appFunctions,
      },
      additionalBehaviors: {
        // The router rewrites a public store's file to `/<app>/<stage>/<store>/<key>`, or answers 404.
        [`${STORAGE_PATH}*`]: {
          origin: new PublicStorageOrigin(storage, storageAccess),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
          compress: true,
          // The cache key ignores the behavior; the router keeps these entries apart from the
          // default behavior's with its own x-platform-host (STORAGE_CACHE_HOST in core).
          cachePolicy,
          // No origin request policy: S3 gets only what the cache key holds.
          responseHeadersPolicy: storageHeaders,
          functionAssociations: [
            { function: router, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
          ],
        },
        // Here only so the distribution holds the not-found origin, which static requests' origin
        // groups name by id. The router handles this path like any other (it's under
        // `/__platform/`, so never a file) and never leaves a request on this origin.
        [NOT_FOUND_PATH]: {
          origin: FunctionUrlOrigin.withOriginAccessControl(notFoundUrl, { originId: NOT_FOUND_ORIGIN_ID }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
          compress: true,
          cachePolicy,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: appHeaders,
          functionAssociations: appFunctions,
        },
      },
    });
    tag(distribution, 'edge');

    // The router's access log (CloudFront standard logging), which the telemetry processor
    // counts per host (`EDGE_LOG_FIELDS`, `v#` rollups): every request and page view a stage
    // serves, its static files included, which no app's own telemetry sees. The processor is its
    // only reader, so it's kept a day. The subscription that feeds it there names the control
    // plane's worker, so the deploy adds it once the worker exists (src/deploy.ts).
    const edgeLog = new logs.LogGroup(this, 'EdgeLog', {
      logGroupName: platformNames.edgeLogGroup,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    tag(edgeLog, 'edge');
    // Log delivery writes to a log group as `delivery.logs.amazonaws.com`. Without this policy it
    // would write an account-wide one of its own, whose size limit other deliveries share.
    const edgeLogPolicy = new logs.ResourcePolicy(this, 'EdgeLogPolicy', {
      resourcePolicyName: platformNames.edgeLogDelivery,
      policyStatements: [
        new iam.PolicyStatement({
          principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: [`${edgeLog.logGroupArn}:log-stream:*`],
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'logs', resource: '*' }) },
          },
        }),
      ],
    });
    const edgeLogSource = new logs.CfnDeliverySource(this, 'EdgeLogSource', {
      name: platformNames.edgeLogDelivery,
      logType: 'ACCESS_LOGS',
      resourceArn: distribution.distributionArn,
    });
    const edgeLogDestination = new logs.CfnDeliveryDestination(this, 'EdgeLogDestination', {
      name: platformNames.edgeLogDelivery,
      deliveryDestinationType: 'CWL',
      destinationResourceArn: edgeLog.logGroupArn,
      outputFormat: 'json',
    });
    edgeLogDestination.node.addDependency(edgeLogPolicy);
    const edgeLogDelivery = new logs.CfnDelivery(this, 'EdgeLogDelivery', {
      deliverySourceName: edgeLogSource.name,
      deliveryDestinationArn: edgeLogDestination.attrArn,
      recordFields: [...EDGE_LOG_FIELDS],
    });
    // It names the source by its name, which is no reference CloudFormation orders by.
    edgeLogDelivery.node.addDependency(edgeLogSource);
    // The public root and nothing else, so a routing mistake can't expose a
    // private store. Listing it makes a missing file a 404 instead of a 403.
    const fromEdge = {
      principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
      conditions: { StringEquals: { 'AWS:SourceArn': distribution.distributionArn } },
    };
    storage.addToResourcePolicy(
      new iam.PolicyStatement({
        ...fromEdge,
        sid: 'EdgeReadsPublicStores',
        actions: ['s3:GetObject'],
        resources: [storage.arnForObjects(`${PUBLIC_STORAGE_ROOT}*`)],
      }),
    );
    storage.addToResourcePolicy(
      new iam.PolicyStatement({
        ...fromEdge,
        sid: 'EdgeFindsMissingPublicFiles',
        actions: ['s3:ListBucket'],
        resources: [storage.bucketArn],
        conditions: {
          ...fromEdge.conditions,
          StringLike: { 's3:prefix': [`${PUBLIC_STORAGE_ROOT}*`] },
        },
      }),
    );

    // The edge floor (control plane edge-floor.ts): a per-client limit at the
    // edge that's on only while the whole edge is busy, since its web ACL bills
    // by the hour. This alarm goes off when the distribution serves
    // `edgeFloorAt` requests in a minute, and the rule hands that to the
    // control plane's worker as its `edge-floor` job, which attaches the web
    // ACL; the worker's watchdog takes it off after an hour back under. Alarm
    // state changes always reach the default bus, so the alarm needs no action.
    // The rule names the worker by ARN: it's deployed after this stack, and
    // its permission to be invoked comes with it (src/deploy.ts).
    const controlPlaneWorkerArn = this.formatArn({
      service: 'lambda',
      resource: 'function',
      resourceName: names.workerFunction(CONTROL_PLANE_APP, PROD_STAGE),
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const floorAt = config.limits.edgeFloorAt;
    const edgeFloor =
      floorAt === undefined
        ? undefined
        : (() => {
            const alarm = new cloudwatch.Alarm(this, 'EdgeFloorAlarm', {
              alarmName: platformNames.edgeFloorAlarm,
              alarmDescription: `The router served ${floorAt} requests in a minute: the edge floor turns on`,
              // Not `distribution.metricRequests()`: CloudFront reports its metrics with
              // `Region: Global` too, and a metric missing a dimension has no data.
              metric: new cloudwatch.Metric({
                namespace: 'AWS/CloudFront',
                metricName: 'Requests',
                dimensionsMap: { DistributionId: distribution.distributionId, Region: 'Global' },
                statistic: 'Sum',
                period: Duration.minutes(1),
              }),
              threshold: floorAt,
              comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
              evaluationPeriods: 1,
              datapointsToAlarm: 1,
              // CloudFront reports nothing for a minute without requests.
              treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
            tag(alarm, 'edge');
            const trigger = new events.Rule(this, 'EdgeFloorTrigger', {
              ruleName: platformNames.edgeFloorAlarm,
              description: 'Turns the edge floor on when its alarm goes off',
              eventPattern: {
                source: ['aws.cloudwatch'],
                detailType: ['CloudWatch Alarm State Change'],
                resources: [alarm.alarmArn],
                detail: { state: { value: ['ALARM'] } },
              },
            });
            // A plain target, not `targets.LambdaFunction`: that adds the invoke permission
            // to this stack, which a fresh platform deploys before the worker exists.
            trigger.addTarget({
              bind: () => ({
                arn: controlPlaneWorkerArn,
                // The worker's `invoke` dispatch (the SDK's DirectPayload).
                input: events.RuleTargetInput.fromObject({
                  __platform: 'invoke',
                  name: EDGE_FLOOR_JOB,
                  payload: {},
                }),
                // Past that, the watchdog has seen the alarm itself.
                retryPolicy: { maximumEventAgeInSeconds: Duration.minutes(15).toSeconds() },
              }),
            });
            tag(trigger, 'edge');
            return { alarmArn: alarm.alarmArn, ruleArn: trigger.ruleArn };
          })();

    // `*.<domain>` in the root zone is a CNAME to the edge host; the console
    // is the zone apex.
    const edgeTarget = route53.RecordTarget.fromAlias(new CloudFrontTarget(distribution));
    const aliases = (prefix: string, recordName: string, target: route53.RecordTarget) => [
      new route53.ARecord(this, `${prefix}A`, { zone, recordName, target }),
      new route53.AaaaRecord(this, `${prefix}Aaaa`, { zone, recordName, target }),
    ];
    aliases('EdgeAlias', config.edgeHost, edgeTarget);
    const consoleAliases = aliases('ConsoleAlias', config.consoleHost, edgeTarget);

    // ---------------------------------------------------------------- email
    // One SES domain identity every app sends from (`<app>@mail.<zone>`); the
    // engine gives each stage that declares `email` a tenant associated with
    // it. Every record lives in this zone, so the root zone needs no change
    // (not Identity.publicHostedZone: that would verify the zone apex).
    const mailDomain = emailDomain(config.zone);
    const mailFromDomain = emailMailFromDomain(mailDomain);
    const mail = new ses.EmailIdentity(this, 'MailIdentity', {
      identity: ses.Identity.domain(mailDomain),
      dkimIdentity: ses.DkimIdentity.easyDkim(ses.EasyDkimSigningKeyLength.RSA_2048_BIT),
      mailFromDomain,
      // Without the MX record SES still sends, with its own bounce domain; DMARC then passes
      // on DKIM alone.
      mailFromBehaviorOnMxFailure: ses.MailFromBehaviorOnMxFailure.USE_DEFAULT_VALUE,
    });
    // Stages' tenants are associated with it and the runtime config names it:
    // a replacement would stop every app's mail until it verified again.
    mail.applyRemovalPolicy(RemovalPolicy.RETAIN);
    tag(mail, 'email');
    // Easy DKIM: three CNAMEs to keys SES holds and rotates. Plain record sets,
    // as CDK makes for a hosted-zone identity: the names are tokens that are
    // already fully qualified, which the record constructs would qualify again.
    for (const [i, record] of mail.dkimRecords.entries()) {
      new route53.CfnRecordSet(this, `MailDkim${i + 1}`, {
        hostedZoneId: zone.hostedZoneId,
        name: record.name,
        type: 'CNAME',
        resourceRecords: [record.value],
        ttl: '1800',
      });
    }
    // MAIL FROM: bounces return to SES, and SPF passes for a domain aligned with the sender's.
    new route53.MxRecord(this, 'MailFromMx', {
      zone,
      recordName: mailFromDomain,
      values: [{ priority: 10, hostName: emailFeedbackHost(this.region) }],
    });
    new route53.TxtRecord(this, 'MailFromSpf', {
      zone,
      recordName: mailFromDomain,
      values: [EMAIL_SPF_RECORD],
    });
    new route53.TxtRecord(this, 'MailDmarc', {
      zone,
      recordName: `_dmarc.${mailDomain}`,
      values: [EMAIL_DMARC_RECORD],
    });

    // What becomes of each message (sent, delivered, bounced, …): the engine has every stage's
    // configuration set publish it to the default bus, the only one SES can use, and this rule hands
    // it to the control plane's worker, which keeps the console's list of messages. As the edge
    // floor's trigger: the worker by ARN, its permission from the deploy (src/deploy.ts).
    const emailEvents = new events.Rule(this, 'EmailEvents', {
      ruleName: platformNames.emailEventsRule,
      description: "Hands SES's events about apps' messages to the control plane",
      eventPattern: {
        source: ['aws.ses'],
        detailType: [
          'Email Sent',
          'Email Delivered',
          'Email Delivery Delayed',
          'Email Bounced',
          'Email Complaint Received',
          'Email Rejected',
        ],
      },
    });
    emailEvents.addTarget({
      bind: () => ({
        arn: controlPlaneWorkerArn,
        input: events.RuleTargetInput.fromObject({
          __platform: 'invoke',
          name: EMAIL_EVENT_JOB,
          payload: events.EventField.fromPath('$.detail'),
        }),
        retryPolicy: { maximumEventAgeInSeconds: Duration.days(1).toSeconds(), maximumRetryAttempts: 185 },
      }),
    });
    tag(emailEvents, 'email');

    // ------------------------------------------------------------ identity
    // App end users, shared by every app (SSO across apps). Apps get their
    // own clients, which the engine creates per stage.
    //
    // Every change to this pool must be an in-place update: a replacement
    // would make a new, empty pool and lose every user (deletionProtection
    // would refuse it, and the old pool is retained). test/stack.test.ts pins
    // its logical id and the properties CloudFormation can't change in place.
    const users = new cognito.UserPool(this, 'Users', {
      userPoolName: platformNames.userPool,
      signInAliases: { email: true },
      autoVerify: { email: true },
      // A new address takes over only once it's verified; until then the user signs in and resets
      // their password with the one they had.
      keepOriginal: { email: true },
      signInCaseSensitive: false,
      selfSignUpEnabled: true,
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      passwordPolicy: {
        minLength: 10,
        requireLowercase: false,
        requireUppercase: false,
        requireDigits: false,
        requireSymbols: false,
      },
      // Sign in with a password or a passkey (managed login offers both). A
      // user who turns on an authenticator app (the account routes) then
      // needs a passkey, or a password plus its code; SMS and email codes are
      // off, so there's no SMS role.
      signInPolicy: { allowedFirstAuthFactors: { password: true, passkey: true } },
      passkeyRelyingPartyId: config.loginHost,
      passkeyUserVerification: cognito.PasskeyUserVerification.REQUIRED,
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false, email: false },
      enableSmsRole: false,
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      // Sign-up and reset codes come from login@ the mail domain, not Cognito's
      // own sender (no-reply@verificationemail.com, 50 a day for the pool).
      // DEVELOPER email from an identity in this account and region needs no
      // sending-authorization policy (that's for Cognito's own sender with a
      // custom From): Cognito sends with its service-linked role
      // (AWSServiceRoleForAmazonCognitoIdpEmailService), which it creates on
      // the first such update with the deploying credentials, CloudFormation's
      // execution role. Without a configuration set or tenant, these count
      // against the account, not any app.
      email: cognito.UserPoolEmail.withSES({
        fromEmail: `${EMAIL_LOGIN_LOCAL_PART}@${mailDomain}`,
        // Quoted: a display name with a dot isn't a plain phrase (RFC 5322).
        fromName: `"${config.domain}"`,
        sesRegion: this.region,
        sesVerifiedDomain: mailDomain,
      }),
    });
    tag(users, 'identity');
    // The pool names the identity by ARN, which CloudFormation can't see as a reference.
    users.node.addDependency(mail);
    // A passkey verified with the device's lock (user verification) counts as two steps on its own,
    // so a user with an authenticator app on isn't asked for its code after one. Not in the L2 yet
    // (https://github.com/aws/aws-cdk/issues/37895).
    const usersCfn = users.node.defaultChild as cognito.CfnUserPool;
    usersCfn.webAuthnFactorConfiguration = 'MULTI_FACTOR_WITH_USER_VERIFICATION';

    // Adds `MFA_CLAIM` to tokens of users with an authenticator app on (src/token-claims.ts).
    const tokenClaimsLogs = new logs.LogGroup(this, 'TokenClaimsLogs', {
      logGroupName: `/aws/lambda/${platformNames.tokenClaims}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const tokenClaims = new NodejsFunction(this, 'TokenClaims', {
      functionName: platformNames.tokenClaims,
      description: "Adds whether a user has an authenticator app on to the user pool's tokens",
      entry: fileURLToPath(new URL('./token-claims.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      // It runs on every sign-in and refresh of every app: one AdminGetUser call.
      memorySize: 256,
      // Cognito gives a trigger 5 s; the handler answers within its own 3 s deadline.
      timeout: Duration.seconds(5),
      // Cognito fails a sign-in or refresh it can't run the trigger for, so apps' functions using
      // up the account's concurrency mustn't take its share (up to ~200 token issues a second).
      reservedConcurrentExecutions: 20,
      logGroup: tokenClaimsLogs,
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        minify: true,
        // The Node.js runtime ships the AWS SDK v3.
        externalModules: ['@aws-sdk/*'],
      },
    });
    // The pool names the function, so neither the role's policy nor Cognito's permission to invoke
    // it can name the pool (a cycle): any pool in this account and region. The permission exists
    // before the pool points at the function, or sign-ins in between would fail.
    const poolsHere = this.formatArn({ service: 'cognito-idp', resource: 'userpool', resourceName: '*' });
    tokenClaims.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['cognito-idp:AdminGetUser'], resources: [poolsHere] }),
    );
    const tokenClaimsInvoke = new lambda.CfnPermission(this, 'TokenClaimsInvoke', {
      action: 'lambda:InvokeFunction',
      functionName: tokenClaims.functionArn,
      principal: 'cognito-idp.amazonaws.com',
      sourceAccount: this.account,
      sourceArn: poolsHere,
    });
    usersCfn.addResourceDependency(tokenClaimsInvoke);
    usersCfn.addPropertyOverride('LambdaConfig.PreTokenGenerationConfig', {
      LambdaArn: tokenClaims.functionArn,
      LambdaVersion: 'V2_0',
    });
    tag(tokenClaims, 'identity');
    const login = users.addDomain('Login', {
      customDomain: { domainName: config.loginHost, certificate: zoneCertificate },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    // Cognito accepts a custom domain only once its parent domain resolves.
    for (const record of consoleAliases) login.node.addDependency(record);
    aliases('LoginAlias', config.loginHost, route53.RecordTarget.fromAlias(new UserPoolDomainTarget(login)));

    // -------------------------------------------------------------- realtime
    // One AppSync Event API for every app: the engine gives each stage that
    // declares `realtime` a channel namespace in it. Browsers reach it through
    // the router (`/__platform/realtime` on the app's own host). Publishing is
    // IAM only (stage roles); subscribing takes the public API key or a token
    // from the app's server, which this authorizer checks. The control plane
    // connects and subscribes with IAM, for the console's live view. There is
    // no API key here: the control plane owns it and extends it nightly, and a drift-
    // reverting stack deploy would fight that.
    const authorizerLogs = new logs.LogGroup(this, 'RealtimeAuthorizerLogs', {
      logGroupName: `/aws/lambda/${platformNames.realtimeAuthorizer}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const authorizer = new NodejsFunction(this, 'RealtimeAuthorizer', {
      functionName: platformNames.realtimeAuthorizer,
      description: 'Checks signed-in subscribe tokens for the realtime Event API',
      entry: fileURLToPath(new URL('./realtime-authorizer.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      // It verifies an HMAC and reads one cached SSM parameter.
      memorySize: 256,
      timeout: Duration.seconds(5),
      logGroup: authorizerLogs,
      // WARN drops Lambda's START/END/REPORT lines, as the engine does for apps' functions: these
      // handlers log nothing of their own, so those lines were all their (billed) log volume.
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        minify: true,
        // The Node.js runtime ships the AWS SDK v3.
        externalModules: ['@aws-sdk/*'],
      },
    });
    // Stage keys only (the token names its stage); SecureStrings decrypt through SSM.
    authorizer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: names.stageKeyParameter('*', '*').replace(/^\//, ''),
          }),
        ],
      }),
    );
    authorizer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [this.formatArn({ service: 'kms', resource: 'key', resourceName: '*' })],
        conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
      }),
    );
    tag(authorizer, 'realtime');

    const realtimeApi = new appsync.CfnApi(this, 'RealtimeApi', {
      name: platformNames.realtimeApi,
      eventConfig: {
        authProviders: [
          { authType: 'API_KEY' },
          { authType: 'AWS_IAM' },
          {
            authType: 'AWS_LAMBDA',
            lambdaAuthorizerConfig: {
              authorizerUri: authorizer.functionArn,
              // A default; each answer sets its own ttlOverride (the token's remaining life).
              authorizerResultTtlInSeconds: 300,
              // Malformed tokens are refused without invoking the function.
              identityValidationExpression: REALTIME_TOKEN_PATTERN,
            },
          },
        ],
        connectionAuthModes: [{ authType: 'API_KEY' }, { authType: 'AWS_IAM' }, { authType: 'AWS_LAMBDA' }],
        defaultPublishAuthModes: [{ authType: 'AWS_IAM' }],
        defaultSubscribeAuthModes: [{ authType: 'AWS_LAMBDA' }],
      },
    });
    // Its domains are in the runtime config and the route store, and stages'
    // namespaces live in it: a replacement would break every realtime app.
    realtimeApi.applyRemovalPolicy(RemovalPolicy.RETAIN);
    tag(realtimeApi, 'realtime');
    authorizer.addPermission('AppSyncInvoke', {
      principal: new iam.ServicePrincipal('appsync.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: realtimeApi.attrApiArn,
    });

    // ------------------------------------------------------------- analytics
    // The browser analytics ingest (src/analytics.ts): every stage's beacons reach it through the
    // router, which adds the secret it checks (the deploy creates that and the router's entry,
    // src/deploy.ts). Reserved concurrency caps what a flood of beacons can cost, and keeps it from
    // taking the concurrency apps' servers and workers share. Its memory is for source maps: a
    // decoded map stays cached, and CPU grows with memory.
    const ingestLogs = new logs.LogGroup(this, 'AnalyticsLogs', {
      logGroupName: `/aws/lambda/${platformNames.analyticsFunction}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const ingest = new NodejsFunction(this, 'Analytics', {
      functionName: platformNames.analyticsFunction,
      description: "Browser analytics ingest: apps' beacons and replay chunks, from the router",
      entry: fileURLToPath(new URL('./analytics.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(10),
      reservedConcurrentExecutions: 50,
      logGroup: ingestLogs,
      // WARN drops Lambda's START/END/REPORT lines, as the engine does for apps' functions: these
      // handlers log nothing of their own, so those lines were all their (billed) log volume.
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      environment: {
        [INGEST_ENV.table]: telemetry.tableName,
        [INGEST_ENV.artifactsBucket]: artifacts.bucketName,
        [INGEST_ENV.replayBucket]: replays.bucketName,
        [INGEST_ENV.secretParameter]: platformNames.analyticsSecretParameter,
        [INGEST_ENV.issuer]: cognitoIssuer(this.region, users.userPoolId),
        [INGEST_ENV.jwksUri]: `${cognitoIssuer(this.region, users.userPoolId)}/.well-known/jwks.json`,
        [INGEST_ENV.replaySessionsPerDay]: String(
          config.limits.replaySessionsPerDay ?? REPLAY_SESSIONS_PER_DAY,
        ),
        [INGEST_ENV.analyticsRetentionDays]: JSON.stringify(
          config.telemetry.analyticsRetentionDays ?? ANALYTICS_RETENTION_DAYS,
        ),
      },
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        minify: true,
        // The Node.js runtime ships the AWS SDK v3.
        externalModules: ['@aws-sdk/*'],
      },
    });
    // Its own rows of the telemetry table: sessions and the session list, users seen, replay counts,
    // salts; and stages' flags, read only.
    const ingestRows = (keys: string[]) => ({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': keys } });
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [telemetry.tableArn],
        conditions: ingestRows([
          telemetryKeys.session('*', '*', '*'),
          telemetryKeys.sessionList('*', '*', '*'),
          telemetryKeys.listedSince('sessions'),
          telemetryKeys.listGaps('sessions', '*', '*'),
          telemetryKeys.dayUsers('*', '*', '*'),
          telemetryKeys.replays('*', '*'),
          telemetryKeys.salt,
        ]),
      }),
    );
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [telemetry.tableArn],
        conditions: ingestRows([telemetryKeys.flags('*', '*')]),
      }),
    );
    // Stages' browser log groups only, which the engine creates: the ingest can't recreate a
    // destroyed stage's.
    const browserGroups = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: names.logGroup('*', '*', 'browser'),
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [browserGroups, `${browserGroups}:log-stream:*`],
      }),
    );
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [artifacts.arnForObjects(names.sourceMapKey('*', '*', '*', '*'))],
      }),
    );
    ingest.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [replays.arnForObjects('*')] }),
    );
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: platformNames.analyticsSecretParameter.replace(/^\//, ''),
          }),
        ],
      }),
    );
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [this.formatArn({ service: 'kms', resource: 'key', resourceName: '*' })],
        conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
      }),
    );
    tag(ingest, 'analytics');
    // Anyone can call it; it answers only requests carrying the router's secret.
    const ingestUrl = ingest.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    // -------------------------------------------------------- compile cache
    // The engine's compile cache builder (src/compile-cache.ts): each deploy has it compile the
    // server and worker bundles on the runtime their functions run (nodejs24.x on arm64; a cache
    // only works for the Node build that made it), and ships the V8 code cache in their zips. It
    // compiles code it doesn't trust into code other functions will run, so it can do nothing but
    // write its own logs: the deploy presigns the one bundle it reads and the one zip it writes. The
    // build is CPU-bound, and Lambda's CPU grows with memory.
    const compileCacheLogs = new logs.LogGroup(this, 'CompileCacheLogs', {
      logGroupName: `/aws/lambda/${COMPILE_CACHE_FUNCTION}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const compileCacheRole = new iam.Role(this, 'CompileCacheRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Compile cache builder: writes its own logs, nothing else',
    });
    compileCacheLogs.grantWrite(compileCacheRole);
    const compileCache = new NodejsFunction(this, 'CompileCache', {
      functionName: COMPILE_CACHE_FUNCTION,
      description: "Compiles deploys' server and worker bundles into the V8 code cache they ship with",
      entry: fileURLToPath(new URL('./compile-cache.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 2048,
      timeout: Duration.seconds(30),
      role: compileCacheRole,
      logGroup: compileCacheLogs,
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      // Node's flags, not V8's: the cache's tag, and so which functions take it, stays the same.
      environment: { NODE_OPTIONS: '--experimental-vm-modules --disable-warning=ExperimentalWarning' },
      bundling: { format: OutputFormat.ESM, target: 'node24', minify: true },
    });
    tag(compileCache, 'compile-cache');

    // ---------------------------------------------------------------- alerts
    const alerts = new sns.Topic(this, 'Alerts', { topicName: platformNames.alertsTopic });
    // A fixed construct id: the default one would spell the address into the
    // logical id, which `cdk diff` prints in public workflow logs.
    if (props.alertEmail) {
      new sns.Subscription(this, 'AlertEmail', {
        topic: alerts,
        protocol: sns.SubscriptionProtocol.EMAIL,
        endpoint: props.alertEmail,
      });
    }
    tag(alerts, 'alerts');

    // ------------------------------------------------------------------- IAM
    const boundary = new iam.ManagedPolicy(this, 'AppBoundary', {
      managedPolicyName: platformNames.boundaryPolicy,
      path: '/platform/',
      description: 'Maximum permissions of any per-stage app role',
      document: iam.PolicyDocument.fromJson(
        policies.boundaryPolicy({
          region: this.region,
          accountId: this.account,
          storageBucket: storage.bucketName,
          realtimeApiId: realtimeApi.attrApiId,
          email: { identityArn: mail.emailIdentityArn, usageTable: telemetry.tableName },
          telemetryTable: telemetry.tableName,
        }),
      ),
    });

    const controlPlaneRole = new iam.Role(this, 'ControlPlaneRole', {
      roleName: platformNames.controlPlaneRole,
      path: '/platform/',
      description: 'Platform control plane (API, deployer, telemetry)',
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.ServicePrincipal('scheduler.amazonaws.com'),
      ),
      inlinePolicies: {
        control: iam.PolicyDocument.fromJson(
          policies.controlPlanePolicy({
            region: this.region,
            accountId: this.account,
            runtime: {
              artifactsBucket: artifacts.bucketName,
              sitesBucket: sites.bucketName,
              storageBucket: storage.bucketName,
              kvsArn: routes.keyValueStoreArn,
              userPoolId: users.userPoolId,
              boundaryPolicyArn: boundary.managedPolicyArn,
              alertsTopicArn: alerts.topicArn,
              realtime: { apiId: realtimeApi.attrApiId },
              email: { identityArn: mail.emailIdentityArn },
              analytics: { replayBucket: replays.bucketName },
              distributionArn: distribution.distributionArn,
            },
          }),
        ),
      },
    });
    tag(controlPlaneRole, 'control-plane');

    // deploy-platform.yml: GitHub Actions on main of this repo only. Both OIDC
    // subject formats: the legacy `repo:<owner>/<repo>:…` and GitHub's
    // immutable `repo:<owner>@<ownerId>/<repo>@<repoId>:…`, so CI keeps
    // working if the repo setting is toggled.
    const github = new iam.OidcProviderNative(this, 'GithubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
      // IAM no longer checks thumbprints for GitHub's issuer, but the field is required.
      thumbprints: ['6938fd4d98bab03faadb97b34396831e3780aea1'],
    });
    const { owner, repo, ownerId, repoId } = config.github;
    const ciRole = new iam.Role(this, 'CiRole', {
      roleName: platformNames.ciRole,
      path: '/platform/',
      description: `GitHub Actions for ${owner}/${repo} (main)`,
      assumedBy: new iam.WebIdentityPrincipal(github.oidcProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': [
            `repo:${owner}/${repo}:ref:refs/heads/main`,
            `repo:${owner}@${ownerId}/${repo}@${repoId}:ref:refs/heads/main`,
          ],
        },
      }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AdministratorAccess')],
      maxSessionDuration: Duration.hours(1),
    });
    tag(ciRole, 'ci');

    // ------------------------------------------------------------ telemetry
    // The log subscriptions (the account's and the router access log's, src/deploy.ts) put their
    // lines into a Firehose stream, which writes what it got every TELEMETRY_BUFFER_SECONDS as one
    // object, and the object's event runs the control plane worker's TELEMETRY_BATCH_JOB on it: one
    // processor run per buffer, every log group's lines of it merged, so its rollup writes follow
    // the series written to, not the lines. Nothing here bills at rest: Firehose and S3 bill by the
    // GB and request, and only buffers with lines are written.
    const telemetryBuffers = new s3.Bucket(this, 'TelemetryBucket', {
      bucketName: platformNames.telemetryBucket(this.account, this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // As long as the worker's dead letters: a buffer dead-lettered and redriven is still here.
      lifecycleRules: [
        {
          id: 'expire-buffers',
          expiration: Duration.days(TELEMETRY_BATCH_RETENTION_DAYS),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Set on the bucket itself: the `eventBridgeEnabled` prop does it with a custom resource and a
    // function of its own.
    (telemetryBuffers.node.defaultChild as s3.CfnBucket).notificationConfiguration = {
      eventBridgeConfiguration: { eventBridgeEnabled: true },
    };
    tag(telemetryBuffers, 'telemetry');

    // What Firehose couldn't deliver (it retries S3 for a day first).
    const deliveryLogs = new logs.LogGroup(this, 'TelemetryDeliveryLogs', {
      logGroupName: `/aws/kinesisfirehose/${platformNames.telemetryStream}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const deliveryLogStream = new logs.LogStream(this, 'TelemetryDeliveryLogStream', {
      logGroup: deliveryLogs,
      logStreamName: 'DestinationDelivery',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const deliveryRole = new iam.Role(this, 'TelemetryDeliveryRole', {
      path: '/platform/',
      description: 'Firehose writes telemetry buffers to their bucket',
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com', {
        conditions: { StringEquals: { 'sts:ExternalId': this.account } },
      }),
    });
    deliveryRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'],
        resources: [telemetryBuffers.bucketArn],
      }),
    );
    deliveryRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject', 's3:GetObject', 's3:AbortMultipartUpload'],
        resources: [
          telemetryBuffers.arnForObjects(`${TELEMETRY_BATCH_PREFIX}*`),
          telemetryBuffers.arnForObjects(`${TELEMETRY_FAILED_PREFIX}*`),
        ],
      }),
    );
    deliveryRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:PutLogEvents'],
        resources: [`${deliveryLogs.logGroupArn}:log-stream:${deliveryLogStream.logStreamName}`],
      }),
    );
    tag(deliveryLogs, 'telemetry');
    tag(deliveryRole, 'telemetry');
    const telemetryStream = new firehose.CfnDeliveryStream(this, 'TelemetryStream', {
      deliveryStreamName: platformNames.telemetryStream,
      deliveryStreamType: 'DirectPut',
      extendedS3DestinationConfiguration: {
        bucketArn: telemetryBuffers.bucketArn,
        roleArn: deliveryRole.roleArn,
        prefix: `${TELEMETRY_BATCH_PREFIX}!{timestamp:yyyy/MM/dd}/`,
        errorOutputPrefix: `${TELEMETRY_FAILED_PREFIX}!{firehose:error-output-type}/!{timestamp:yyyy/MM/dd}/`,
        // The interval decides, far past today's traffic (a minute of it is a few KB of gzip); the
        // size bounds what one run reads, unzips and holds: 4 MiB is ~30k lines, ~12 MB unzipped,
        // which took ~1 s and ~20 MB of the worker's 512 MB (measured on real lines, November 2026).
        bufferingHints: { intervalInSeconds: TELEMETRY_BUFFER_SECONDS, sizeInMBs: 4 },
        // Each record is a subscription payload CloudWatch Logs gzipped already; the processor
        // unzips the object as one gzip stream.
        compressionFormat: 'UNCOMPRESSED',
        cloudWatchLoggingOptions: {
          enabled: true,
          logGroupName: deliveryLogs.logGroupName,
          logStreamName: deliveryLogStream.logStreamName,
        },
      },
    });
    // Firehose checks its role can write when the stream is created.
    telemetryStream.node.addDependency(deliveryRole);
    tag(telemetryStream, 'telemetry');

    // The role the deploy gives both subscriptions (they name it with the stream).
    const telemetryLogsRole = new iam.Role(this, 'TelemetryLogsRole', {
      roleName: platformNames.telemetryLogsRole,
      path: '/platform/',
      description: "CloudWatch Logs puts the log subscriptions' lines into the telemetry stream",
      assumedBy: new iam.ServicePrincipal('logs.amazonaws.com', {
        conditions: { StringLike: { 'aws:SourceArn': this.formatArn({ service: 'logs', resource: '*' }) } },
      }),
    });
    telemetryLogsRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['firehose:PutRecord', 'firehose:PutRecordBatch'],
        resources: [telemetryStream.attrArn],
      }),
    );
    tag(telemetryLogsRole, 'telemetry');

    // As the edge floor's trigger: the worker by ARN, its permission from the deploy (src/deploy.ts).
    const telemetryTrigger = new events.Rule(this, 'TelemetryTrigger', {
      ruleName: platformNames.telemetryStream,
      description: 'Runs the telemetry processor on each buffer Firehose writes',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [telemetryBuffers.bucketName] },
          object: { key: [{ prefix: TELEMETRY_BATCH_PREFIX }] },
        },
      },
    });
    telemetryTrigger.addTarget({
      bind: () => ({
        arn: controlPlaneWorkerArn,
        input: events.RuleTargetInput.fromObject({
          __platform: 'invoke',
          name: TELEMETRY_BATCH_JOB,
          payload: {
            bucket: events.EventField.fromPath('$.detail.bucket.name'),
            key: events.EventField.fromPath('$.detail.object.key'),
          },
        }),
        // A day of tries (EventBridge's default, spelled out) while the worker can't be reached:
        // throttled, or between a fresh platform's stack and its first control plane deploy.
        retryPolicy: { maximumEventAgeInSeconds: Duration.days(1).toSeconds(), maximumRetryAttempts: 185 },
      }),
    });
    tag(telemetryTrigger, 'telemetry');

    // The worker reads buffers. List lets a buffer that expired read as missing rather than denied.
    new iam.Policy(this, 'ControlPlaneTelemetryBuffers', {
      policyName: 'telemetry-buffers',
      roles: [controlPlaneRole],
      statements: [
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [telemetryBuffers.arnForObjects(`${TELEMETRY_BATCH_PREFIX}*`)],
        }),
        new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [telemetryBuffers.bucketArn] }),
      ],
    });

    // ------------------------------------------------------- runtime config
    // What every stage deploy needs, read by the control plane and the CLI.
    const runtime: PlatformRuntimeConfig = {
      v: 1,
      target: 'aws',
      accountId: this.account,
      region: this.region,
      domain: config.domain,
      ...(config.hosts ? { hosts: config.hosts } : {}),
      publicScheme: 'https',
      artifactsBucket: artifacts.bucketName,
      sitesBucket: sites.bucketName,
      storageBucket: storage.bucketName,
      stateTable: state.tableName,
      telemetryTable: telemetry.tableName,
      boundaryPolicyArn: boundary.managedPolicyArn,
      kvsArn: routes.keyValueStoreArn,
      distributionArn: distribution.distributionArn,
      ...(edgeFloor ? { edgeFloor } : {}),
      userPoolId: users.userPoolId,
      loginUrl: `https://${config.loginHost}`,
      alertsTopicArn: alerts.topicArn,
      // The control plane's worker, deployed after this stack; its name is fixed.
      telemetryFunctionArn: controlPlaneWorkerArn,
      realtime: {
        apiId: realtimeApi.attrApiId,
        httpDomain: realtimeApi.attrDnsHttp,
        realtimeDomain: realtimeApi.attrDnsRealtime,
      },
      email: { domain: mailDomain, identityArn: mail.emailIdentityArn },
      analytics: { replayBucket: replays.bucketName },
    };
    new ssm.StringParameter(this, 'RuntimeConfig', {
      parameterName: platformNames.runtimeConfigParameter,
      description: 'Shared platform resources (the platform-foundation stack)',
      stringValue: this.toJsonString(runtime),
    });

    new CfnOutput(this, 'ControlPlaneRoleArn', { value: controlPlaneRole.roleArn });
    new CfnOutput(this, 'CiRoleArn', { value: ciRole.roleArn });
    new CfnOutput(this, 'DistributionDomainName', { value: distribution.distributionDomainName });
    new CfnOutput(this, 'RealtimeApiId', { value: realtimeApi.attrApiId });
    // The deploy writes the router's entry for the ingest from it (src/deploy.ts).
    new CfnOutput(this, ANALYTICS_URL_OUTPUT, { value: ingestUrl.url });
    new CfnOutput(this, TELEMETRY_OUTPUTS.stream, { value: telemetryStream.attrArn });
    new CfnOutput(this, TELEMETRY_OUTPUTS.logsRole, { value: telemetryLogsRole.roleArn });
    new CfnOutput(this, TELEMETRY_OUTPUTS.trigger, { value: telemetryTrigger.ruleArn });
    new CfnOutput(this, EMAIL_EVENTS_OUTPUT, { value: emailEvents.ruleArn });
  }
}

/**
 * The storage bucket's public root through OAC. `S3BucketOrigin` would also
 * let the distribution read the whole bucket, private stores included; the
 * stack grants it the public root itself.
 */
class PublicStorageOrigin extends cloudfront.OriginBase {
  constructor(bucket: s3.IBucket, access: cloudfront.IOriginAccessControl) {
    super(bucket.bucketRegionalDomainName, {
      originId: 'storage',
      originPath: `/${PUBLIC_STORAGE_ROOT}`,
      originAccessControlId: access.originAccessControlId,
    });
  }

  protected override renderS3OriginConfig(): cloudfront.CfnDistribution.S3OriginConfigProperty {
    // OAC, not an origin access identity.
    return { originAccessIdentity: '' };
  }
}

/**
 * `platformNames.routerFunction` and a hash of the router's code, built with a
 * stand-in for the route store's id (a token here, which doesn't stay the same
 * string from one synth to the next; the store itself never changes).
 */
export function routerFunctionName(consoleHost: string): string {
  const code = routerFunctionCode({ kvsId: 'routes', consoleHost });
  return `${platformNames.routerFunction}-${createHash('sha256').update(code).digest('hex').slice(0, 10)}`;
}

/** The headers function's name, after its code as the router's is. */
export function headersFunctionName(): string {
  const code = buildHeadersFunctionCode({ kvsId: 'routes' });
  return `${HEADERS_FUNCTION}-${createHash('sha256').update(code).digest('hex').slice(0, 10)}`;
}

/** `DEFAULT_RESPONSE_HEADERS`' HSTS max-age, which the response headers policies send. */
const HSTS_MAX_AGE = Duration.seconds(
  Number(/max-age=(\d+)/.exec(DEFAULT_RESPONSE_HEADERS['strict-transport-security']!)![1]),
);

/** `platform:managed` + `platform:component` on every taggable resource under `scope`. */
function tag(scope: IConstruct, component: string): void {
  for (const [key, value] of Object.entries(platformTags(component))) Tags.of(scope).add(key, value);
}

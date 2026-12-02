/** The platform's alerts topic (SNS, in the foundation stack): what reaches its admins by email. */
import { Context, Effect, Layer } from 'effect';
import { Aws } from '../aws/clients.ts';
import type { AwsError } from '../aws/error.ts';
import { Settings } from '../config.ts';

export class AlertsTopic extends Context.Service<
  AlertsTopic,
  {
    /** Publishes to the topic; nothing when the platform has none (`plat dev`). */
    publish(subject: string, message: string): Effect.Effect<void, AwsError>;
  }
>()('@ericminassian/platform-control-plane/AlertsTopic') {
  static readonly layer: Layer.Layer<AlertsTopic, never, Aws | Settings> = Layer.effect(
    AlertsTopic,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const publish = Effect.fn('AlertsTopic.publish')(function* (subject: string, message: string) {
        const { alertsTopicArn } = yield* settings.runtime;
        if (!alertsTopicArn) return;
        yield* aws.sns.send(
          (m) => new m.PublishCommand({ TopicArn: alertsTopicArn, Subject: subject, Message: message }),
        );
      });
      return AlertsTopic.of({ publish });
    }),
  );
}

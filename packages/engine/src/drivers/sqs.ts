import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SetQueueAttributesCommand,
  TagQueueCommand,
} from '@aws-sdk/client-sqs';
import { Effect } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound, ResourceFailed } from '../errors.ts';

export interface QueueState {
  name: string;
  url: string;
  arn: string;
  created: boolean;
}

export const getQueueUrl = Effect.fn('getQueueUrl')(function* (name: string) {
  const res = yield* ignoreNotFound(send('sqs', new GetQueueUrlCommand({ QueueName: name })));
  return res?.QueueUrl;
});

/** A queue's visibility timeout in seconds; undefined when the queue doesn't exist. */
export const getQueueVisibility = Effect.fn('getQueueVisibility')(function* (name: string) {
  const url = yield* getQueueUrl(name);
  if (!url) return undefined;
  const res = yield* ignoreNotFound(
    send('sqs', new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['VisibilityTimeout'] })),
  );
  const value = res?.Attributes?.VisibilityTimeout;
  return value === undefined ? undefined : Number(value);
});

export const setQueueAttributes = Effect.fn('setQueueAttributes')(function* (
  url: string,
  attributes: Record<string, string>,
) {
  yield* send('sqs', new SetQueueAttributesCommand({ QueueUrl: url, Attributes: attributes }));
});

export const ensureQueue = Effect.fn('ensureQueue')(
  function* (spec: { name: string; attributes?: Record<string, string>; tags?: Record<string, string> }) {
    let url = yield* getQueueUrl(spec.name);
    let created = false;
    if (!url) {
      const res = yield* send(
        'sqs',
        new CreateQueueCommand({ QueueName: spec.name, Attributes: spec.attributes, tags: spec.tags }),
      );
      url = res.QueueUrl!;
      created = true;
      yield* Effect.logInfo('created queue');
    } else {
      if (spec.attributes && Object.keys(spec.attributes).length) {
        yield* send('sqs', new SetQueueAttributesCommand({ QueueUrl: url, Attributes: spec.attributes }));
      }
      if (spec.tags) yield* send('sqs', new TagQueueCommand({ QueueUrl: url, Tags: spec.tags }));
    }
    const attrs = yield* send(
      'sqs',
      new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['QueueArn'] }),
    );
    return { name: spec.name, url, arn: attrs.Attributes!.QueueArn!, created } satisfies QueueState;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `queue ${spec.name}` }),
);

export const deleteQueue = Effect.fn('deleteQueue')(
  function* (name: string) {
    const url = yield* getQueueUrl(name);
    if (!url) return false;
    yield* ignoreNotFound(send('sqs', new DeleteQueueCommand({ QueueUrl: url })));
    yield* Effect.logInfo('deleted queue');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `queue ${name}` }),
);

export const listQueues = Effect.fn('listQueues')(function* (prefix: string) {
  const out: Array<{ name: string; url: string }> = [];
  let NextToken: string | undefined;
  do {
    const res = yield* send('sqs', new ListQueuesCommand({ QueueNamePrefix: prefix, NextToken }));
    for (const url of res.QueueUrls ?? []) out.push({ url, name: url.slice(url.lastIndexOf('/') + 1) });
    NextToken = res.NextToken;
  } while (NextToken);
  return out;
});

/** Messages a queue holds (visible, in flight and delayed); undefined when it doesn't exist. */
export const queueDepth = Effect.fn('queueDepth')(function* (url: string) {
  const res = yield* ignoreNotFound(
    send(
      'sqs',
      new GetQueueAttributesCommand({
        QueueUrl: url,
        AttributeNames: [
          'ApproximateNumberOfMessages',
          'ApproximateNumberOfMessagesNotVisible',
          'ApproximateNumberOfMessagesDelayed',
        ],
      }),
    ),
  );
  if (!res) return undefined;
  const a = res.Attributes ?? {};
  return (
    Number(a.ApproximateNumberOfMessages ?? 0) +
    Number(a.ApproximateNumberOfMessagesNotVisible ?? 0) +
    Number(a.ApproximateNumberOfMessagesDelayed ?? 0)
  );
});

/**
 * Moves every message visible on `from` to `to`, rewritten by `transform`,
 * deleting each once it's sent. Answers how many moved. Messages in flight
 * elsewhere stay where they are.
 */
export const moveMessages = Effect.fn('moveMessages')(function* (
  from: string,
  to: string,
  transform: (body: string, receiveCount: number) => string,
) {
  let moved = 0;
  for (;;) {
    const res = yield* send(
      'sqs',
      new ReceiveMessageCommand({
        QueueUrl: from,
        MaxNumberOfMessages: 10,
        VisibilityTimeout: 60,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
    );
    const messages = res.Messages ?? [];
    if (messages.length === 0) return moved;
    const sent = yield* send(
      'sqs',
      new SendMessageBatchCommand({
        QueueUrl: to,
        Entries: messages.map((m, i) => ({
          Id: String(i),
          MessageBody: transform(m.Body ?? '', Number(m.Attributes?.ApproximateReceiveCount ?? '1')),
        })),
      }),
    );
    const ok = new Set((sent.Successful ?? []).map((e) => e.Id));
    const done = messages.filter((_, i) => ok.has(String(i)));
    if (done.length)
      yield* send(
        'sqs',
        new DeleteMessageBatchCommand({
          QueueUrl: from,
          Entries: done.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle! })),
        }),
      );
    moved += done.length;
    if (done.length < messages.length)
      return yield* new ResourceFailed({
        message: `could not move ${messages.length - done.length} messages from ${from}`,
      });
  }
});

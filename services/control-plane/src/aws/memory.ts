/**
 * DynamoDB in memory, at the document client's `send`: what tests and the
 * demo run the real repositories on, so the conditions, keys and indexes the
 * repositories write are checked by the same code that runs on AWS.
 *
 * It answers the commands and the expression language the control plane
 * uses (top-level attributes; comparisons, `AND`/`OR`/`NOT`, `BETWEEN`, `IN`,
 * `attribute_exists`, `attribute_not_exists`, `begins_with`, `contains`,
 * `size`; `SET` with `+`/`-`, `if_not_exists` and `list_append`, `REMOVE`,
 * `ADD`, `DELETE`). Anything else throws, so a test fails rather than
 * passing on semantics DynamoDB doesn't have. Every table is keyed by
 * `pk`/`sk`, and an index `<name>` by `<name>pk`/`<name>sk`, as the
 * foundation's tables are.
 */
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { absurd } from 'effect';
import type { FakeSend } from './clients.ts';
import type { Item, Key } from './dynamodb.ts';

export interface MemoryDynamo {
  /** The document client's `send`, for `Aws.layerFake({ ddb })`. */
  readonly send: FakeSend;
  /** A table's items, ordered by key. */
  items(table: string): ReadonlyArray<Item>;
  /** Writes an item as it is, without conditions. */
  put(table: string, item: Item): void;
  /** Empties every table. */
  clear(): void;
}

type Names = Readonly<Record<string, string>> | undefined;
type Values = Readonly<Record<string, unknown>> | undefined;

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

type Token =
  | { readonly t: 'name'; readonly v: string }
  | { readonly t: 'value'; readonly v: string }
  | { readonly t: 'op'; readonly v: string }
  | { readonly t: 'word'; readonly v: string };

const tokenize = (expression: string): Token[] => {
  const tokens: Token[] = [];
  const re = /\s*(?:(#[A-Za-z0-9_]+)|(:[A-Za-z0-9_]+)|(<>|<=|>=|[=<>()+,-])|([A-Za-z_][A-Za-z0-9_]*))/y;
  let at = 0;
  while (at < expression.length) {
    if (/^\s*$/.test(expression.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(expression);
    if (!m) throw new Error(`memory DynamoDB can't read "${expression}" at ${at}`);
    at = re.lastIndex;
    if (m[1]) tokens.push({ t: 'name', v: m[1] });
    else if (m[2]) tokens.push({ t: 'value', v: m[2] });
    else if (m[3]) tokens.push({ t: 'op', v: m[3] });
    else if (m[4]) tokens.push({ t: 'word', v: m[4] });
  }
  return tokens;
};

type Operand =
  | { readonly k: 'path'; readonly name: string }
  | { readonly k: 'value'; readonly value: unknown }
  | { readonly k: 'size'; readonly name: string };

type Condition =
  | { readonly k: 'and' | 'or'; readonly a: Condition; readonly b: Condition }
  | { readonly k: 'not'; readonly a: Condition }
  | { readonly k: 'cmp'; readonly op: string; readonly a: Operand; readonly b: Operand }
  | { readonly k: 'between'; readonly a: Operand; readonly lo: Operand; readonly hi: Operand }
  | { readonly k: 'in'; readonly a: Operand; readonly list: ReadonlyArray<Operand> }
  | { readonly k: 'fn'; readonly fn: string; readonly args: ReadonlyArray<Operand> };

class Parser {
  private i = 0;
  private readonly tokens: Token[];
  private readonly names: Names;
  private readonly values: Values;
  private readonly source: string;
  constructor(tokens: Token[], names: Names, values: Values, source: string) {
    this.tokens = tokens;
    this.names = names;
    this.values = values;
    this.source = source;
  }

  fail(what: string): never {
    throw new Error(`memory DynamoDB: ${what} in "${this.source}"`);
  }
  peek(): Token | undefined {
    return this.tokens[this.i];
  }
  done(): boolean {
    return this.i >= this.tokens.length;
  }
  next(): Token {
    const t = this.tokens[this.i++];
    return t ?? this.fail('unexpected end');
  }
  isWord(word: string): boolean {
    const t = this.peek();
    return t?.t === 'word' && t.v.toUpperCase() === word;
  }
  isOp(op: string): boolean {
    const t = this.peek();
    return t?.t === 'op' && t.v === op;
  }
  expectOp(op: string): void {
    if (!this.isOp(op)) this.fail(`expected "${op}"`);
    this.i++;
  }

  path(): string {
    const t = this.next();
    if (t.t === 'name') {
      const name = this.names?.[t.v];
      return name ?? this.fail(`${t.v} has no ExpressionAttributeNames entry`);
    }
    if (t.t === 'word') return t.v;
    return this.fail('expected an attribute');
  }
  value(): unknown {
    const t = this.next();
    if (t.t !== 'value') this.fail('expected a value');
    if (!this.values || !(t.v in this.values)) this.fail(`${t.v} has no ExpressionAttributeValues entry`);
    return this.values[t.v];
  }

  operand(): Operand {
    const t = this.peek();
    if (t?.t === 'value') return { k: 'value', value: this.value() };
    if (t?.t === 'word' && t.v === 'size') {
      this.i++;
      this.expectOp('(');
      const name = this.path();
      this.expectOp(')');
      return { k: 'size', name };
    }
    return { k: 'path', name: this.path() };
  }

  condition(): Condition {
    let a = this.conjunction();
    while (this.isWord('OR')) {
      this.i++;
      a = { k: 'or', a, b: this.conjunction() };
    }
    return a;
  }
  conjunction(): Condition {
    let a = this.negation();
    while (this.isWord('AND')) {
      this.i++;
      a = { k: 'and', a, b: this.negation() };
    }
    return a;
  }
  negation(): Condition {
    if (this.isWord('NOT')) {
      this.i++;
      return { k: 'not', a: this.negation() };
    }
    return this.primary();
  }
  primary(): Condition {
    if (this.isOp('(')) {
      this.i++;
      const c = this.condition();
      this.expectOp(')');
      return c;
    }
    const t = this.peek();
    const fns = ['attribute_exists', 'attribute_not_exists', 'begins_with', 'contains'];
    if (t?.t === 'word' && fns.includes(t.v)) {
      this.i++;
      this.expectOp('(');
      const args: Operand[] = [this.operand()];
      while (this.isOp(',')) {
        this.i++;
        args.push(this.operand());
      }
      this.expectOp(')');
      return { k: 'fn', fn: t.v, args };
    }
    const a = this.operand();
    if (this.isWord('BETWEEN')) {
      this.i++;
      const lo = this.operand();
      if (!this.isWord('AND')) this.fail('expected AND in BETWEEN');
      this.i++;
      return { k: 'between', a, lo, hi: this.operand() };
    }
    if (this.isWord('IN')) {
      this.i++;
      this.expectOp('(');
      const list = [this.operand()];
      while (this.isOp(',')) {
        this.i++;
        list.push(this.operand());
      }
      this.expectOp(')');
      return { k: 'in', a, list };
    }
    const op = this.next();
    if (op.t !== 'op' || !['=', '<>', '<', '<=', '>', '>='].includes(op.v))
      this.fail('expected a comparison');
    return { k: 'cmp', op: op.v, a, b: this.operand() };
  }
}

const MISSING = Symbol('missing');

const read = (item: Item | undefined, o: Operand): unknown => {
  if (o.k === 'value') return o.value;
  const v = item && Object.hasOwn(item, o.name) ? item[o.name] : MISSING;
  if (o.k === 'path') return v;
  if (v === MISSING) return MISSING;
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  if (v instanceof Set) return v.size;
  if (v instanceof Uint8Array) return v.byteLength;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return MISSING;
};

const comparable = (a: unknown, b: unknown) =>
  (typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string');

const equal = (a: unknown, b: unknown): boolean => {
  if (a instanceof Set && b instanceof Set) return a.size === b.size && [...a].every((x) => b.has(x));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
    );
  }
  return a === b;
};

const compare = (op: string, a: unknown, b: unknown): boolean => {
  if (op === '=') return a !== MISSING && equal(a, b);
  // A missing attribute is not equal to anything.
  if (op === '<>') return a === MISSING || b === MISSING || !equal(a, b);
  if (!comparable(a, b)) return false;
  const x = a as number | string;
  const y = b as number | string;
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
};

const evaluate = (c: Condition, item: Item | undefined): boolean => {
  switch (c.k) {
    case 'and':
      return evaluate(c.a, item) && evaluate(c.b, item);
    case 'or':
      return evaluate(c.a, item) || evaluate(c.b, item);
    case 'not':
      return !evaluate(c.a, item);
    case 'cmp':
      return compare(c.op, read(item, c.a), read(item, c.b));
    case 'between': {
      const v = read(item, c.a);
      return compare('>=', v, read(item, c.lo)) && compare('<=', v, read(item, c.hi));
    }
    case 'in': {
      const v = read(item, c.a);
      return v !== MISSING && c.list.some((o) => equal(v, read(item, o)));
    }
    case 'fn': {
      const [first, second] = c.args;
      const v = first ? read(item, first) : MISSING;
      if (c.fn === 'attribute_exists') return v !== MISSING;
      if (c.fn === 'attribute_not_exists') return v === MISSING;
      const arg = second ? read(item, second) : MISSING;
      if (c.fn === 'begins_with')
        return typeof v === 'string' && typeof arg === 'string' && v.startsWith(arg);
      if (typeof v === 'string') return typeof arg === 'string' && v.includes(arg);
      if (v instanceof Set || Array.isArray(v)) return [...v].some((x) => equal(x, arg));
      return false;
    }
    default:
      return absurd(c);
  }
};

const condition = (expression: string | undefined, names: Names, values: Values) => {
  if (!expression) return () => true;
  const p = new Parser(tokenize(expression), names, values, expression);
  const c = p.condition();
  if (!p.done()) p.fail('unexpected input');
  return (item: Item | undefined) => evaluate(c, item);
};

type SetValue =
  | { readonly k: 'operand'; readonly o: Operand }
  | { readonly k: 'if_not_exists'; readonly name: string; readonly fallback: SetValue }
  | { readonly k: 'list_append'; readonly a: SetValue; readonly b: SetValue }
  | { readonly k: 'arith'; readonly op: '+' | '-'; readonly a: SetValue; readonly b: SetValue };

type Action =
  | { readonly k: 'set'; readonly name: string; readonly v: SetValue }
  | { readonly k: 'remove'; readonly name: string }
  | { readonly k: 'add' | 'delete'; readonly name: string; readonly value: unknown };

const parseUpdate = (expression: string, names: Names, values: Values): Action[] => {
  const p = new Parser(tokenize(expression), names, values, expression);
  const setOperand = (): SetValue => {
    const t = p.peek();
    if (t?.t === 'word' && (t.v === 'if_not_exists' || t.v === 'list_append')) {
      p.next();
      p.expectOp('(');
      if (t.v === 'if_not_exists') {
        const name = p.path();
        p.expectOp(',');
        const fallback = setOperand();
        p.expectOp(')');
        return { k: 'if_not_exists', name, fallback };
      }
      const a = setOperand();
      p.expectOp(',');
      const b = setOperand();
      p.expectOp(')');
      return { k: 'list_append', a, b };
    }
    return { k: 'operand', o: p.operand() };
  };
  const actions: Action[] = [];
  while (!p.done()) {
    const clause = p.next();
    const word = clause.t === 'word' ? clause.v.toUpperCase() : '';
    if (!['SET', 'REMOVE', 'ADD', 'DELETE'].includes(word)) p.fail('expected SET, REMOVE, ADD or DELETE');
    do {
      if (p.isOp(',')) p.next();
      const name = p.path();
      if (word === 'SET') {
        p.expectOp('=');
        let v = setOperand();
        if (p.isOp('+') || p.isOp('-')) {
          const op = p.next().v as '+' | '-';
          v = { k: 'arith', op, a: v, b: setOperand() };
        }
        actions.push({ k: 'set', name, v });
      } else if (word === 'REMOVE') actions.push({ k: 'remove', name });
      else actions.push({ k: word === 'ADD' ? 'add' : 'delete', name, value: p.value() });
    } while (p.isOp(','));
  }
  return actions;
};

const resolve = (v: SetValue, item: Item): unknown => {
  switch (v.k) {
    case 'operand': {
      const r = read(item, v.o);
      if (r === MISSING) throw new Error(`memory DynamoDB: an update reads a missing attribute`);
      return r;
    }
    case 'if_not_exists':
      return Object.hasOwn(item, v.name) ? item[v.name] : resolve(v.fallback, item);
    case 'list_append': {
      const a = resolve(v.a, item);
      const b = resolve(v.b, item);
      if (!Array.isArray(a) || !Array.isArray(b)) throw new Error('memory DynamoDB: list_append needs lists');
      return [...(a as ReadonlyArray<unknown>), ...(b as ReadonlyArray<unknown>)];
    }
    case 'arith': {
      const a = resolve(v.a, item);
      const b = resolve(v.b, item);
      if (typeof a !== 'number' || typeof b !== 'number')
        throw new Error('memory DynamoDB: + and - need numbers');
      return v.op === '+' ? a + b : a - b;
    }
    default:
      return absurd(v);
  }
};

const KEYS: ReadonlySet<string> = new Set(['pk', 'sk']);

/** `item` with `actions` applied; the names of the attributes they touched. */
const applyUpdate = (item: Item, actions: ReadonlyArray<Action>): { next: Item; touched: string[] } => {
  const next: Item = { ...item };
  const touched: string[] = [];
  for (const a of actions) {
    if (KEYS.has(a.name)) throw new Error(`memory DynamoDB: an update can't change the key (${a.name})`);
    touched.push(a.name);
    if (a.k === 'set') next[a.name] = clone(resolve(a.v, item));
    else if (a.k === 'remove') delete next[a.name];
    else if (a.k === 'add') {
      const had = next[a.name];
      if (typeof a.value === 'number') {
        if (had !== undefined && typeof had !== 'number')
          throw new Error('memory DynamoDB: ADD to a non-number');
        next[a.name] = (had ?? 0) + a.value;
      } else if (a.value instanceof Set) {
        if (had !== undefined && !(had instanceof Set)) throw new Error('memory DynamoDB: ADD to a non-set');
        const merged = new Set<unknown>(had instanceof Set ? had : undefined);
        for (const x of a.value) merged.add(x);
        next[a.name] = merged;
      } else throw new Error('memory DynamoDB: ADD takes a number or a set');
    } else {
      const had = next[a.name];
      if (!(a.value instanceof Set)) throw new Error('memory DynamoDB: DELETE takes a set');
      if (had instanceof Set) {
        const left = new Set([...had].filter((x) => !(a.value as Set<unknown>).has(x)));
        // DynamoDB has no empty sets: the attribute goes.
        if (left.size) next[a.name] = left;
        else delete next[a.name];
      }
    }
  }
  return { next, touched };
};

const clone = <A>(a: A): A => structuredClone(a);

const project = (item: Item, projection: string | undefined, names: Names): Item => {
  if (!projection) return clone(item);
  const p = new Parser(tokenize(projection), names, undefined, projection);
  const keep = [p.path()];
  while (p.isOp(',')) {
    p.next();
    keep.push(p.path());
  }
  return Object.fromEntries(keep.filter((k) => Object.hasOwn(item, k)).map((k) => [k, clone(item[k])]));
};

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const keyOf = (item: Key) => `${String(item.pk)}\u0000${String(item.sk)}`;

const sortValue = (v: unknown) =>
  typeof v === 'number' ? v.toString().padStart(24, '0') : typeof v === 'string' ? v : '';

/** An in-memory DynamoDB with no tables yet (they appear on first write). */
export const memoryDynamo = (): MemoryDynamo => {
  const tables = new Map<string, Map<string, Item>>();
  const tableOf = (name: string) => {
    let t = tables.get(name);
    if (!t) {
      t = new Map();
      tables.set(name, t);
    }
    return t;
  };
  const sorted = (name: string) =>
    [...tableOf(name).values()].toSorted((a, b) => keyOf(a).localeCompare(keyOf(b)));

  const putItem = (table: string, item: Item) => {
    if (typeof item.pk !== 'string' || typeof item.sk !== 'string')
      throw new Error('memory DynamoDB: items need string pk and sk');
    tableOf(table).set(keyOf(item), clone(item));
  };

  const get = (input: {
    TableName: string;
    Key: Key;
    ProjectionExpression?: string;
    ExpressionAttributeNames?: Names;
  }) => {
    const item = tableOf(input.TableName).get(keyOf(input.Key));
    return {
      Item: item ? project(item, input.ProjectionExpression, input.ExpressionAttributeNames) : undefined,
    };
  };

  interface Write {
    readonly TableName: string;
    readonly ConditionExpression?: string;
    readonly ExpressionAttributeNames?: Names;
    readonly ExpressionAttributeValues?: Values;
  }

  /** Whether `write`'s condition holds on the item at `key`. */
  const holds = (write: Write, key: Key) =>
    condition(
      write.ConditionExpression,
      write.ExpressionAttributeNames,
      write.ExpressionAttributeValues,
    )(tableOf(write.TableName).get(keyOf(key)));

  const doPut = (input: Write & { Item: Item; ReturnValues?: string }) => {
    if (!holds(input, input.Item)) throw conditionFailed();
    const old = tableOf(input.TableName).get(keyOf(input.Item));
    putItem(input.TableName, input.Item);
    return { Attributes: input.ReturnValues === 'ALL_OLD' && old ? clone(old) : undefined };
  };

  const doUpdate = (input: Write & { Key: Key; UpdateExpression?: string; ReturnValues?: string }) => {
    if (!holds(input, input.Key)) throw conditionFailed();
    const table = tableOf(input.TableName);
    const old = table.get(keyOf(input.Key));
    const actions = input.UpdateExpression
      ? parseUpdate(input.UpdateExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)
      : [];
    const { next, touched } = applyUpdate(old ?? { ...input.Key }, actions);
    table.set(keyOf(input.Key), next);
    const r = input.ReturnValues;
    const attributes =
      r === 'ALL_NEW'
        ? clone(next)
        : r === 'ALL_OLD'
          ? old && clone(old)
          : r === 'UPDATED_NEW'
            ? Object.fromEntries(
                touched.filter((k) => Object.hasOwn(next, k)).map((k) => [k, clone(next[k])]),
              )
            : r === 'UPDATED_OLD' && old
              ? Object.fromEntries(
                  touched.filter((k) => Object.hasOwn(old, k)).map((k) => [k, clone(old[k])]),
                )
              : undefined;
    return { Attributes: attributes };
  };

  const doDelete = (input: Write & { Key: Key; ReturnValues?: string }) => {
    if (!holds(input, input.Key)) throw conditionFailed();
    const table = tableOf(input.TableName);
    const old = table.get(keyOf(input.Key));
    table.delete(keyOf(input.Key));
    return { Attributes: input.ReturnValues === 'ALL_OLD' && old ? clone(old) : undefined };
  };

  interface Read {
    readonly TableName: string;
    readonly IndexName?: string;
    readonly KeyConditionExpression?: string;
    readonly FilterExpression?: string;
    readonly ProjectionExpression?: string;
    readonly ExpressionAttributeNames?: Names;
    readonly ExpressionAttributeValues?: Values;
    readonly ScanIndexForward?: boolean;
    readonly Limit?: number;
    readonly ExclusiveStartKey?: Key;
    readonly Select?: string;
  }

  const readItems = (input: Read, scan: boolean) => {
    const pkName = input.IndexName ? `${input.IndexName}pk` : 'pk';
    const skName = input.IndexName ? `${input.IndexName}sk` : 'sk';
    const names = input.ExpressionAttributeNames;
    const values = input.ExpressionAttributeValues;
    const matchesKey = condition(input.KeyConditionExpression, names, values);
    const filter = condition(input.FilterExpression, names, values);
    let items = sorted(input.TableName).filter((i) => i[pkName] !== undefined && (scan || matchesKey(i)));
    if (!scan) {
      items = items.toSorted((a, b) => sortValue(a[skName]).localeCompare(sortValue(b[skName])));
      if (input.ScanIndexForward === false) items.reverse();
    }
    if (input.ExclusiveStartKey) {
      const after = items.findIndex((i) => keyOf(i) === keyOf(input.ExclusiveStartKey!));
      items = after === -1 ? [] : items.slice(after + 1);
    }
    // `Limit` caps the items read, before the filter, as DynamoDB's does.
    const limited = input.Limit !== undefined && items.length > input.Limit;
    const page = limited ? items.slice(0, input.Limit) : items;
    const last = page.at(-1);
    const out = page.filter(filter);
    return {
      Items: out.map((i) => project(i, input.ProjectionExpression, names)),
      Count: out.length,
      ScannedCount: page.length,
      LastEvaluatedKey:
        limited && last
          ? Object.fromEntries(
              [...new Set(['pk', 'sk', pkName, skName])].filter((k) => k in last).map((k) => [k, last[k]]),
            )
          : undefined,
    };
  };

  const transact = (input: {
    TransactItems: ReadonlyArray<{
      Put?: Write & { Item: Item };
      Update?: Write & { Key: Key; UpdateExpression?: string };
      Delete?: Write & { Key: Key };
      ConditionCheck?: Write & { Key: Key };
    }>;
  }) => {
    const reasons = input.TransactItems.map((t) => {
      const w = t.Put ?? t.Update ?? t.Delete ?? t.ConditionCheck;
      if (!w) throw new Error('memory DynamoDB: an empty transaction item');
      const key = t.Put ? t.Put.Item : (w as { Key: Key }).Key;
      return holds(w, key) ? 'None' : 'ConditionalCheckFailed';
    });
    if (reasons.some((r) => r !== 'None')) {
      throw new TransactionCanceledException({
        message: `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.join(', ')}]`,
        $metadata: {},
        CancellationReasons: reasons.map((Code) => ({ Code })),
      });
    }
    for (const t of input.TransactItems) {
      if (t.Put) doPut(t.Put);
      else if (t.Update) doUpdate(t.Update);
      else if (t.Delete) doDelete(t.Delete);
    }
    return {};
  };

  const send: FakeSend = (command) => {
    const input = command.input;
    if (command instanceof GetCommand) return get(input);
    if (command instanceof PutCommand) return doPut(input);
    if (command instanceof UpdateCommand) return doUpdate(input);
    if (command instanceof DeleteCommand) return doDelete(input);
    if (command instanceof QueryCommand) return readItems(input, false);
    if (command instanceof ScanCommand) return readItems(input, true);
    if (command instanceof TransactWriteCommand) return transact(input);
    if (command instanceof BatchGetCommand) {
      const batch: BatchGetCommand = command;
      const Responses: Record<string, Item[]> = {};
      for (const [table, { Keys = [] }] of Object.entries(batch.input.RequestItems ?? {})) {
        Responses[table] = Keys.flatMap((Key) => {
          const { Item } = get({ TableName: table, Key });
          return Item ? [Item] : [];
        });
      }
      return { Responses, UnprocessedKeys: {} };
    }
    if (command instanceof BatchWriteCommand) {
      const batch: BatchWriteCommand = command;
      for (const [table, writes] of Object.entries(batch.input.RequestItems ?? {})) {
        for (const w of writes) {
          if (w.PutRequest?.Item) putItem(table, w.PutRequest.Item);
          else if (w.DeleteRequest?.Key) tableOf(table).delete(keyOf(w.DeleteRequest.Key));
        }
      }
      return { UnprocessedItems: {} };
    }
    throw new Error(`memory DynamoDB doesn't answer ${command.constructor.name}`);
  };

  return {
    send,
    items: (table) => sorted(table).map(clone),
    put: putItem,
    clear: () => tables.clear(),
  };
};

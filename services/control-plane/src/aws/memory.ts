/**
 * DynamoDB in memory, at the document client's `send`: what tests and the
 * demo run the real repositories on, so the conditions, keys and indexes the
 * repositories write are checked by the same code that runs on AWS.
 *
 * It answers the commands and the expression language the control plane uses (writes to top-level attributes,
 * conditions on paths into them (`a.b`) too; comparisons, `AND`/`OR`/`NOT`, `BETWEEN`, `IN`,
 * `attribute_exists`, `attribute_not_exists`, `attribute_type`, `begins_with`, `contains`, `size`; `SET` with
 * `+`/`-`, `if_not_exists` and `list_append`, `REMOVE`, `ADD`, `DELETE`). Anything else throws, so a test
 * fails rather than passing on semantics DynamoDB doesn't have, and what DynamoDB refuses is refused with its
 * `ValidationException`: expressions with operands of the wrong type, reserved words, or names and values
 * nothing uses; two operations on one item in a transaction; items and keys past their sizes. A page of a
 * query or a scan ends at 1 MB, as DynamoDB's does. Every table is keyed by `pk`/`sk`, and an index `<name>`
 * by `<name>pk`/`<name>sk`, as the foundation's tables are.
 */
import {
  ConditionalCheckFailedException,
  DynamoDBServiceException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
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
import { type Item, itemBytes, type Key } from './dynamodb.ts';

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

/** What DynamoDB answers a request it won't take, whatever its table holds. */
const invalid = (message: string) =>
  new DynamoDBServiceException({
    name: 'ValidationException',
    $fault: 'client',
    message,
    $metadata: { httpStatusCode: 400 },
  });

// ---------------------------------------------------------------------------
// Values and items
// ---------------------------------------------------------------------------

/**
 * A value as the document client sends it: without the undefined fields (`removeUndefinedValues`),
 * and with the errors of its own it throws on what has no form in DynamoDB.
 */
const marshalled = (v: unknown): unknown => {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`Special numeric value ${v} is not allowed`);
    if (v > Number.MAX_SAFE_INTEGER) throw new Error(`Number ${v} is greater than Number.MAX_SAFE_INTEGER.`);
    if (v < Number.MIN_SAFE_INTEGER) throw new Error(`Number ${v} is lesser than Number.MIN_SAFE_INTEGER.`);
    return v;
  }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (v instanceof Uint8Array) return structuredClone(v);
  if (v instanceof Set) {
    if (v.size === 0) throw new Error('Pass a non-empty set, or options.convertEmptyValues=true.');
    return structuredClone(v);
  }
  if (Array.isArray(v)) return v.filter((x) => x !== undefined).map(marshalled);
  if (typeof v === 'object') {
    const prototype: unknown = Object.getPrototypeOf(v);
    if (prototype === Object.prototype || prototype === null) return marshalledFields(v as Item);
  }
  throw new Error(
    `Unsupported type passed: ${Object.prototype.toString.call(v)}. Pass options.convertClassInstanceToMap=true`,
  );
};
const marshalledFields = (item: Item): Item =>
  Object.fromEntries(
    Object.entries(item).flatMap(([k, v]) => (v === undefined ? [] : [[k, marshalled(v)] as const])),
  );

const ITEM_MAX_BYTES = 400 * 1024;
/** What a query or a scan reads in one page, before its filter and projection, whatever its `Limit`. */
const PAGE_MAX_BYTES = 1024 * 1024;
const TRANSACTION_MAX_BYTES = 4 * 1024 * 1024;
const PARTITION_KEY_MAX_BYTES = 2048;
const SORT_KEY_MAX_BYTES = 1024;
/** An attribute that is part of a key, the table's or an index's (`gsi1pk`). */
const KEY_ATTRIBUTE = /^(?:(gsi\d+))?(pk|sk)$/;

/** Refuses a value no key can have, of the table or of an index (which an item needn't be in). */
const checkKeyValue = (attribute: string, v: unknown) => {
  const [, index, part] = KEY_ATTRIBUTE.exec(attribute) ?? [];
  if (part === undefined) return;
  const where = index ? ` IndexName: ${index}, IndexKey: ${attribute}` : ` Key: ${attribute}`;
  if (typeof v !== 'string')
    throw invalid(
      `One or more parameter values were invalid: Type mismatch for ${index ? 'Index Key' : 'key'} ${attribute} expected: S actual: ${v === undefined ? 'NULL' : typeOf(v)}`,
    );
  if (v === '')
    throw invalid(
      `One or more parameter values are not valid. The AttributeValue for a key attribute cannot contain an empty string value.${where}`,
    );
  const max = part === 'pk' ? PARTITION_KEY_MAX_BYTES : SORT_KEY_MAX_BYTES;
  if (Buffer.byteLength(v) > max)
    throw invalid(
      `One or more parameter values were invalid: Size of ${part === 'pk' ? 'hashkey' : 'rangekey'} has exceeded the maximum size limit of ${max} bytes`,
    );
};

/** Refuses an item too large, or with a key no table or index takes. */
const checkItem = (item: Item, message: string): Item => {
  for (const attribute of ['pk', 'sk', ...Object.keys(item)]) checkKeyValue(attribute, item[attribute]);
  if (itemBytes(item) > ITEM_MAX_BYTES) throw invalid(message);
  return item;
};

/** A request's key: the table's attributes and no other. */
const checkKey = (key: Key | undefined): Key => {
  if (!key || Object.keys(key).length !== 2 || !('pk' in key) || !('sk' in key))
    throw invalid('The provided key element does not match the schema');
  for (const attribute of ['pk', 'sk']) checkKeyValue(attribute, key[attribute]);
  return key;
};

/** Strings in DynamoDB's order, which is their UTF-8 bytes'. */
const compareText = (a: string, b: string): number => {
  let i = 0;
  while (i < a.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  const x = a.charCodeAt(i);
  const y = b.charCodeAt(i);
  // Only surrogates are in another order in UTF-16.
  if (x >= 0xd800 && y >= 0xd800) return Buffer.compare(Buffer.from(a), Buffer.from(b));
  return i === a.length ? (i === b.length ? 0 : -1) : i === b.length ? 1 : x - y;
};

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
  const re = /\s*(?:(#[A-Za-z0-9_]+)|(:[A-Za-z0-9_]+)|(<>|<=|>=|[=<>()+,.-])|([A-Za-z_][A-Za-z0-9_]*))/y;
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

/** Words DynamoDB takes as an attribute's name only through a `#name`. */
const RESERVED: ReadonlySet<string> = new Set(
  `ABORT ABSOLUTE ACTION ADD AFTER AGENT AGGREGATE ALL ALLOCATE ALTER ANALYZE AND ANY ARCHIVE ARE ARRAY AS ASC
  ASCII ASENSITIVE ASSERTION ASYMMETRIC AT ATOMIC ATTACH ATTRIBUTE AUTH AUTHORIZATION AUTHORIZE AUTO AVG BACK
  BACKUP BASE BATCH BEFORE BEGIN BETWEEN BIGINT BINARY BIT BLOB BLOCK BOOLEAN BOTH BREADTH BUCKET BULK BY BYTE
  CACHE CALL CALLED CALLING CAPACITY CASCADE CASCADED CASE CAST CATALOG CHAR CHARACTER CHECK CLASS CLOB CLOSE
  CLUSTER CLUSTERED CLUSTERING CLUSTERS COALESCE COLLATE COLLATION COLLECTION COLUMN COLUMNS COMBINE COMMENT
  COMMIT COMPACT COMPILE COMPRESS CONDITION CONFLICT CONNECT CONNECTION CONSISTENCY CONSISTENT CONSTRAINT
  CONSTRAINTS CONSTRUCTOR CONSUMED CONTINUE CONVERT COPY CORRESPONDING COUNT COUNTER CREATE CROSS CUBE CURRENT
  CURSOR CYCLE DATA DATABASE DATE DATETIME DAY DEALLOCATE DEC DECIMAL DECLARE DEFAULT DEFERRABLE DEFERRED DEFINE
  DEFINED DEFINITION DELETE DELIMITED DEPTH DEREF DESC DESCRIBE DESCRIPTOR DETACH DETERMINISTIC DIAGNOSTICS
  DIRECTORIES DISABLE DISCONNECT DISTINCT DISTRIBUTE DO DOMAIN DOUBLE DROP DUMP DURATION DYNAMIC EACH ELEMENT
  ELSE ELSEIF EMPTY ENABLE END EQUAL EQUALS ERROR ESCAPE ESCAPED EVAL EVALUATE EXCEEDED EXCEPT EXCEPTION
  EXCEPTIONS EXCLUSIVE EXEC EXECUTE EXISTS EXIT EXPLAIN EXPLODE EXPORT EXPRESSION EXTENDED EXTERNAL EXTRACT FAIL
  FALSE FAMILY FETCH FIELDS FILE FILTER FILTERING FINAL FINISH FIRST FIXED FLATTERN FLOAT FOR FORCE FOREIGN
  FORMAT FORWARD FOUND FREE FROM FULL FUNCTION FUNCTIONS GENERAL GENERATE GET GLOB GLOBAL GO GOTO GRANT GREATER
  GROUP GROUPING HANDLER HASH HAVE HAVING HEAP HIDDEN HOLD HOUR IDENTIFIED IDENTITY IF IGNORE IMMEDIATE IMPORT IN
  INCLUDING INCLUSIVE INCREMENT INCREMENTAL INDEX INDEXED INDEXES INDICATOR INFINITE INITIALLY INLINE INNER
  INNTER INOUT INPUT INSENSITIVE INSERT INSTEAD INT INTEGER INTERSECT INTERVAL INTO INVALIDATE IS ISOLATION ITEM
  ITEMS ITERATE JOIN KEY KEYS LAG LANGUAGE LARGE LAST LATERAL LEAD LEADING LEAVE LEFT LENGTH LESS LEVEL LIKE
  LIMIT LIMITED LINES LIST LOAD LOCAL LOCALTIME LOCALTIMESTAMP LOCATION LOCATOR LOCK LOCKS LOG LOGED LONG LOOP
  LOWER MAP MATCH MATERIALIZED MAX MAXLEN MEMBER MERGE METHOD METRICS MIN MINUS MINUTE MISSING MOD MODE MODIFIES
  MODIFY MODULE MONTH MULTI MULTISET NAME NAMES NATIONAL NATURAL NCHAR NCLOB NEW NEXT NO NONE NOT NULL NULLIF
  NUMBER NUMERIC OBJECT OF OFFLINE OFFSET OLD ON ONLINE ONLY OPAQUE OPEN OPERATOR OPTION OR ORDER ORDINALITY
  OTHER OTHERS OUT OUTER OUTPUT OVER OVERLAPS OVERRIDE OWNER PAD PARALLEL PARAMETER PARAMETERS PARTIAL PARTITION
  PARTITIONED PARTITIONS PATH PERCENT PERCENTILE PERMISSION PERMISSIONS PIPE PIPELINED PLAN POOL POSITION
  PRECISION PREPARE PRESERVE PRIMARY PRIOR PRIVATE PRIVILEGES PROCEDURE PROCESSED PROJECT PROJECTION PROPERTY
  PROVISIONING PUBLISH PUT QUERY QUIT QUORUM RAISE RANDOM RANGE RANK RAW READ READS REAL REBUILD RECORD RECURSIVE
  REDUCE REF REFERENCE REFERENCES REFERENCING REGEXP REGION REINDEX RELATIVE RELEASE REMAINDER RENAME REPEAT
  REPLACE REQUEST RESET RESIGNAL RESOURCE RESPONSE RESTORE RESTRICT RESULT RETURN RETURNING RETURNS REVERSE
  REVOKE RIGHT ROLE ROLES ROLLBACK ROLLUP ROUTINE ROW ROWS RULE RULES SAMPLE SATISFIES SAVE SAVEPOINT SCAN SCHEMA
  SCOPE SCROLL SEARCH SECOND SECTION SEGMENT SEGMENTS SELECT SELF SEMI SENSITIVE SEPARATE SEQUENCE SERIALIZABLE
  SESSION SET SETS SHARD SHARE SHARED SHORT SHOW SIGNAL SIMILAR SIZE SKEWED SMALLINT SNAPSHOT SOME SOURCE SPACE
  SPACES SPARSE SPECIFIC SPECIFICTYPE SPLIT SQL SQLCODE SQLERROR SQLEXCEPTION SQLSTATE SQLWARNING START STATE
  STATIC STATUS STORAGE STORE STORED STREAM STRING STRUCT STYLE SUB SUBMULTISET SUBPARTITION SUBSTRING SUBTYPE
  SUM SUPER SYMMETRIC SYNONYM SYSTEM TABLE TABLESAMPLE TEMP TEMPORARY TERMINATE TEXT THAN THEN THROUGHPUT TIME
  TIMESTAMP TIMEZONE TINYINT TO TOKEN TOTAL TOUCH TRAILING TRANSACTION TRANSFORM TRANSLATE TRANSLATION TREAT
  TRIGGER TRIM TRUE TRUNCATE TTL TUPLE TYPE UNDER UNDO UNION UNIQUE UNIT UNKNOWN UNLOGGED UNNEST UNPROCESSED
  UNSIGNED UNTIL UPDATE UPPER URL USAGE USE USER USERS USING UUID VACUUM VALUE VALUED VALUES VARCHAR VARIABLE
  VARIANCE VARINT VARYING VIEW VIEWS VIRTUAL VOID WAIT WHEN WHENEVER WHERE WHILE WINDOW WITH WITHIN WITHOUT WORK
  WRAPPED WRITE YEAR ZONE`.split(/\s+/),
);

const EXPRESSION_MAX_BYTES = 4096;
const OPERATORS_MAX = 300;

/** A request's `ExpressionAttributeNames` and `…Values`, and which of them its expressions use. */
class Bindings {
  private readonly names: Names;
  private readonly values: Values;
  private readonly used = new Set<string>();
  constructor(input: {
    readonly ExpressionAttributeNames?: Names;
    readonly ExpressionAttributeValues?: Values;
  }) {
    this.names = input.ExpressionAttributeNames;
    this.values = input.ExpressionAttributeValues && marshalledFields(input.ExpressionAttributeValues);
    if (this.names && Object.keys(this.names).length === 0)
      throw invalid('ExpressionAttributeNames must not be empty');
    if (this.values && Object.keys(this.values).length === 0)
      throw invalid('ExpressionAttributeValues must not be empty');
  }
  name(placeholder: string): string | undefined {
    this.used.add(placeholder);
    return this.names?.[placeholder];
  }
  /** `MISSING` when the request doesn't give it. */
  value(placeholder: string): unknown {
    this.used.add(placeholder);
    return this.values && Object.hasOwn(this.values, placeholder) ? this.values[placeholder] : MISSING;
  }
  /** Once every expression is read: DynamoDB refuses names and values that none uses. */
  done(): void {
    for (const [what, given] of [
      ['Names', this.names],
      ['Values', this.values],
    ] as const) {
      const unused = Object.keys(given ?? {}).filter((k) => !this.used.has(k));
      if (unused.length)
        throw invalid(
          `Value provided in ExpressionAttribute${what} unused in expressions: keys: {${unused.join(', ')}}`,
        );
    }
  }
}

/** Not there, which null isn't. */
const MISSING = Symbol('missing');

type Operand =
  /** An attribute, and the fields into it (`a.b`). */
  | { readonly k: 'path'; readonly name: string; readonly into: ReadonlyArray<string> }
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
  private operators = 0;
  private readonly tokens: Token[];
  private readonly bindings: Bindings;
  private readonly source: string;
  constructor(source: string, bindings: Bindings) {
    if (source === '') throw invalid('Invalid expression: The expression can not be empty;');
    if (Buffer.byteLength(source) > EXPRESSION_MAX_BYTES)
      throw invalid('Invalid expression: Expression size has exceeded the maximum allowed size;');
    this.tokens = tokenize(source);
    this.bindings = bindings;
    this.source = source;
  }

  fail(what: string): never {
    throw new Error(`memory DynamoDB: ${what} in "${this.source}"`);
  }
  refuse(what: string): never {
    throw invalid(`Invalid expression: ${what} in "${this.source}"`);
  }
  /** Counts an operator or function: an expression has 300 at most. */
  operator(): void {
    if (++this.operators > OPERATORS_MAX)
      this.refuse('The expression contains too many operators or functions');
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
    if (t.t === 'name')
      return (
        this.bindings.name(t.v) ??
        this.refuse(`An expression attribute name used in the document path is not defined; name: ${t.v}`)
      );
    if (t.t === 'word') {
      if (RESERVED.has(t.v.toUpperCase()))
        this.refuse(`Attribute name is a reserved keyword; reserved keyword: ${t.v}`);
      return t.v;
    }
    return this.fail('expected an attribute');
  }
  value(): unknown {
    const t = this.next();
    if (t.t !== 'value') this.fail('expected a value');
    const value = this.bindings.value(t.v);
    return value === MISSING
      ? this.refuse(
          `An expression attribute value used in expression is not defined; attribute value: ${t.v}`,
        )
      : value;
  }

  /** Refuses a given value (not an attribute's, which only the item says) of a type `what` doesn't take. */
  takes(what: string, types: ReadonlyArray<string>, operands: ReadonlyArray<Operand | undefined>): void {
    for (const o of operands) {
      if (o?.k === 'value' && !types.includes(typeOf(o.value)))
        this.refuse(
          `Incorrect operand type for operator or function; operator or function: ${what}, operand type: ${typeOf(o.value)}`,
        );
    }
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
    const name = this.path();
    const into: string[] = [];
    while (this.isOp('.')) {
      this.i++;
      into.push(this.path());
    }
    return { k: 'path', name, into };
  }

  condition(): Condition {
    let a = this.conjunction();
    while (this.isWord('OR')) {
      this.i++;
      this.operator();
      a = { k: 'or', a, b: this.conjunction() };
    }
    return a;
  }
  conjunction(): Condition {
    let a = this.negation();
    while (this.isWord('AND')) {
      this.i++;
      this.operator();
      a = { k: 'and', a, b: this.negation() };
    }
    return a;
  }
  negation(): Condition {
    if (this.isWord('NOT')) {
      this.i++;
      this.operator();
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
    const fns = ['attribute_exists', 'attribute_not_exists', 'attribute_type', 'begins_with', 'contains'];
    if (t?.t === 'word' && fns.includes(t.v)) {
      this.i++;
      this.expectOp('(');
      const args: Operand[] = [this.operand()];
      while (this.isOp(',')) {
        this.i++;
        args.push(this.operand());
      }
      this.expectOp(')');
      this.operator();
      const arity = t.v === 'attribute_exists' || t.v === 'attribute_not_exists' ? 1 : 2;
      if (args.length !== arity)
        this.refuse(`Incorrect number of operands for operator or function; operator or function: ${t.v}`);
      if (args[0]?.k !== 'path') this.refuse(`${t.v} takes a document path first`);
      if (t.v === 'begins_with') this.takes(t.v, ['S', 'B'], args.slice(1));
      if (t.v === 'attribute_type') this.takes(t.v, ['S'], args.slice(1));
      return { k: 'fn', fn: t.v, args };
    }
    const a = this.operand();
    this.operator();
    if (this.isWord('BETWEEN')) {
      this.i++;
      const lo = this.operand();
      if (!this.isWord('AND')) this.fail('expected AND in BETWEEN');
      this.i++;
      const hi = this.operand();
      this.takes('BETWEEN', ORDERED, [a, lo, hi]);
      if (lo.k === 'value' && hi.k === 'value') {
        if (typeOf(lo.value) !== typeOf(hi.value))
          this.refuse('The BETWEEN operator requires same data type for lower and upper bounds');
        if (compare('>', lo.value, hi.value))
          this.refuse('The BETWEEN operator requires upper bound to be greater than or equal to lower bound');
      }
      return { k: 'between', a, lo, hi };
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
    const b = this.operand();
    if (op.v !== '=' && op.v !== '<>') this.takes(op.v, ORDERED, [a, b]);
    if (JSON.stringify(a) === JSON.stringify(b))
      this.refuse('The first operand must be distinct from the remaining operands for this operator');
    return { k: 'cmp', op: op.v, a, b };
  }
}

const read = (item: Item | undefined, o: Operand): unknown => {
  if (o.k === 'value') return o.value;
  const v = item && Object.hasOwn(item, o.name) ? item[o.name] : MISSING;
  if (o.k === 'path')
    return o.into.reduce<unknown>(
      (at, field) =>
        at && typeof at === 'object' && Object.hasOwn(at, field)
          ? (at as Record<string, unknown>)[field]
          : MISSING,
      v,
    );
  if (v === MISSING) return MISSING;
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  if (v instanceof Set) return v.size;
  if (v instanceof Uint8Array) return v.byteLength;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return MISSING;
};

/** DynamoDB's name of a value's type, for `attribute_type`. */
const typeOf = (v: unknown): string =>
  v === null
    ? 'NULL'
    : typeof v === 'string'
      ? 'S'
      : typeof v === 'number'
        ? 'N'
        : typeof v === 'boolean'
          ? 'BOOL'
          : v instanceof Uint8Array
            ? 'B'
            : v instanceof Set
              ? typeof [...v][0] === 'number'
                ? 'NS'
                : 'SS'
              : Array.isArray(v)
                ? 'L'
                : 'M';
/** Types that have an order. */
const ORDERED = ['S', 'N', 'B'];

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
  const c = typeof a === 'string' ? compareText(a, b as string) : (a as number) - (b as number);
  return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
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
      if (c.fn === 'attribute_type') return v !== MISSING && typeOf(v) === arg;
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

/** An expression's condition, and whether an item meets it: any does without one. */
const parseCondition = (expression: string | undefined, bindings: Bindings): Condition | undefined => {
  if (expression === undefined) return undefined;
  const p = new Parser(expression, bindings);
  const c = p.condition();
  if (!p.done()) p.fail('unexpected input');
  return c;
};
const meets = (c: Condition | undefined, item: Item | undefined): boolean => !c || evaluate(c, item);

type SetValue =
  | { readonly k: 'operand'; readonly o: Operand }
  | { readonly k: 'if_not_exists'; readonly name: string; readonly fallback: SetValue }
  | { readonly k: 'list_append'; readonly a: SetValue; readonly b: SetValue }
  | { readonly k: 'arith'; readonly op: '+' | '-'; readonly a: SetValue; readonly b: SetValue };

type Action =
  | { readonly k: 'set'; readonly name: string; readonly v: SetValue }
  | { readonly k: 'remove'; readonly name: string }
  | { readonly k: 'add' | 'delete'; readonly name: string; readonly value: unknown };

const KEYS: ReadonlySet<string> = new Set(['pk', 'sk']);

const parseUpdate = (expression: string, bindings: Bindings): Action[] => {
  const p = new Parser(expression, bindings);
  const clauses = new Set<string>();
  const setOperand = (): SetValue => {
    const t = p.peek();
    if (t?.t === 'word' && (t.v === 'if_not_exists' || t.v === 'list_append')) {
      p.next();
      p.expectOp('(');
      p.operator();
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
    if (clauses.has(word)) p.refuse(`The "${word}" section can only be used once in an update expression`);
    clauses.add(word);
    do {
      if (p.isOp(',')) p.next();
      const name = p.path();
      if (KEYS.has(name)) p.refuse(`Cannot update attribute ${name}. This attribute is part of the key`);
      if (actions.some((a) => a.name === name))
        p.refuse(`Two document paths overlap with each other; path one: [${name}], path two: [${name}]`);
      p.operator();
      if (word === 'SET') {
        p.expectOp('=');
        let v = setOperand();
        if (p.isOp('+') || p.isOp('-')) {
          const op = p.next().v as '+' | '-';
          p.operator();
          v = { k: 'arith', op, a: v, b: setOperand() };
        }
        actions.push({ k: 'set', name, v });
      } else if (word === 'REMOVE') actions.push({ k: 'remove', name });
      else actions.push({ k: word === 'ADD' ? 'add' : 'delete', name, value: p.value() });
    } while (p.isOp(','));
  }
  return actions;
};

const WRONG_TYPE = 'An operand in the update expression has an incorrect data type';

const resolve = (v: SetValue, item: Item): unknown => {
  switch (v.k) {
    case 'operand': {
      const r = read(item, v.o);
      if (r === MISSING)
        throw invalid('The provided expression refers to an attribute that does not exist in the item');
      return r;
    }
    case 'if_not_exists':
      return Object.hasOwn(item, v.name) ? item[v.name] : resolve(v.fallback, item);
    case 'list_append': {
      const a = resolve(v.a, item);
      const b = resolve(v.b, item);
      if (!Array.isArray(a) || !Array.isArray(b)) throw invalid(WRONG_TYPE);
      return [...(a as ReadonlyArray<unknown>), ...(b as ReadonlyArray<unknown>)];
    }
    case 'arith': {
      const a = resolve(v.a, item);
      const b = resolve(v.b, item);
      if (typeof a !== 'number' || typeof b !== 'number') throw invalid(WRONG_TYPE);
      return v.op === '+' ? a + b : a - b;
    }
    default:
      return absurd(v);
  }
};

/** `item` with `actions` applied; the names of the attributes they touched. */
const applyUpdate = (item: Item, actions: ReadonlyArray<Action>): { next: Item; touched: string[] } => {
  const next: Item = { ...item };
  const touched: string[] = [];
  for (const a of actions) {
    touched.push(a.name);
    if (a.k === 'set') next[a.name] = clone(resolve(a.v, item));
    else if (a.k === 'remove') delete next[a.name];
    else if (a.k === 'add') {
      const had = next[a.name];
      if (typeof a.value === 'number') {
        if (had !== undefined && typeof had !== 'number') throw invalid(WRONG_TYPE);
        next[a.name] = (had ?? 0) + a.value;
      } else if (a.value instanceof Set) {
        if (had !== undefined && !(had instanceof Set)) throw invalid(WRONG_TYPE);
        const merged = new Set<unknown>(had instanceof Set ? had : undefined);
        for (const x of a.value) merged.add(x);
        next[a.name] = merged;
      } else throw invalid(WRONG_TYPE);
    } else {
      const had = next[a.name];
      if (!(a.value instanceof Set)) throw invalid(WRONG_TYPE);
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

/** The attributes a projection keeps; undefined for all of them. */
const parseProjection = (projection: string | undefined, bindings: Bindings): string[] | undefined => {
  if (projection === undefined) return undefined;
  const p = new Parser(projection, bindings);
  const keep = [p.path()];
  while (p.isOp(',')) {
    p.next();
    keep.push(p.path());
  }
  if (new Set(keep).size !== keep.length) p.refuse('Two document paths overlap with each other');
  return keep;
};
const project = (item: Item, keep: ReadonlyArray<string> | undefined): Item =>
  keep
    ? Object.fromEntries(keep.filter((k) => Object.hasOwn(item, k)).map((k) => [k, clone(item[k])]))
    : clone(item);

/** Every value a condition compares with. */
const valuesIn = (c: Condition): unknown[] => {
  const given = (o: Operand | undefined) => (o?.k === 'value' ? [o.value] : []);
  switch (c.k) {
    case 'and':
    case 'or':
      return [...valuesIn(c.a), ...valuesIn(c.b)];
    case 'not':
      return valuesIn(c.a);
    case 'cmp':
      return [c.a, c.b].flatMap(given);
    case 'between':
      return [c.a, c.lo, c.hi].flatMap(given);
    case 'in':
      return [c.a, ...c.list].flatMap(given);
    case 'fn':
      return c.args.flatMap(given);
    default:
      return absurd(c);
  }
};
/** Refuses a key condition but `pk = …`, alone or with one on the sort key, both of what's queried. */
const checkKeyCondition = (c: Condition | undefined, pkName: string, skName: string) => {
  const [first, second] = c?.k === 'and' ? [c.a, c.b] : [c, undefined];
  const attribute = (part: Condition | undefined) => {
    const o =
      part?.k === 'cmp' || part?.k === 'between' ? part.a : part?.k === 'fn' ? part.args[0] : undefined;
    return o?.k === 'path' && o.into.length === 0 ? o.name : undefined;
  };
  const on = [first, second].map(attribute);
  if (first?.k !== 'cmp' || first.op !== '=' || on[0] !== pkName)
    throw invalid(`Query condition missed key schema element: ${pkName}`);
  for (const v of valuesIn(first)) checkKeyValue(pkName, v);
  if (!second) return;
  const supported =
    (second.k === 'cmp' && second.op !== '<>') ||
    second.k === 'between' ||
    (second.k === 'fn' && second.fn === 'begins_with');
  if (!supported || on[1] !== skName) throw invalid('Query key condition not supported');
  for (const v of valuesIn(second)) checkKeyValue(skName, v);
};

/** Every attribute a condition reads. */
const attributesIn = (c: Condition): string[] => {
  const named = (o: Operand | undefined) => (o && o.k !== 'value' ? [o.name] : []);
  switch (c.k) {
    case 'and':
    case 'or':
      return [...attributesIn(c.a), ...attributesIn(c.b)];
    case 'not':
      return attributesIn(c.a);
    case 'cmp':
      return [c.a, c.b].flatMap(named);
    case 'between':
      return [c.a, c.lo, c.hi].flatMap(named);
    case 'in':
      return [c.a, ...c.list].flatMap(named);
    case 'fn':
      return c.args.flatMap(named);
    default:
      return absurd(c);
  }
};

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const keyOf = (item: Key) => `${String(item.pk)}\u0000${String(item.sk)}`;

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
  const byKey = (a: Item, b: Item) =>
    compareText(String(a.pk), String(b.pk)) || compareText(String(a.sk), String(b.sk));

  const putItem = (table: string, given: Item) => {
    const item = checkItem(marshalledFields(given), 'Item size has exceeded the maximum allowed size');
    tableOf(table).set(keyOf(item), item);
  };

  const get = (input: {
    TableName: string;
    Key: Key;
    ProjectionExpression?: string;
    ExpressionAttributeNames?: Names;
  }) => {
    const bindings = new Bindings(input);
    const keep = parseProjection(input.ProjectionExpression, bindings);
    bindings.done();
    const item = tableOf(input.TableName).get(keyOf(checkKey(input.Key)));
    return { Item: item ? project(item, keep) : undefined };
  };

  interface Write {
    readonly TableName: string;
    readonly ConditionExpression?: string;
    readonly ExpressionAttributeNames?: Names;
    readonly ExpressionAttributeValues?: Values;
    readonly ReturnValues?: string;
  }
  /** A write DynamoDB takes: whose item, whether its condition holds, and what it makes of the item. */
  interface Planned {
    readonly table: Map<string, Item>;
    readonly key: string;
    readonly old: Item | undefined;
    readonly holds: boolean;
    /** The item after it (undefined: none), and the attributes it touched. */
    readonly result: () => { readonly next: Item | undefined; readonly touched?: ReadonlyArray<string> };
  }

  const planned = (
    input: Write & { UpdateExpression?: string },
    key: Key,
    result: (old: Item | undefined, actions: ReadonlyArray<Action>) => ReturnType<Planned['result']>,
  ): Planned => {
    const bindings = new Bindings(input);
    const when = parseCondition(input.ConditionExpression, bindings);
    const actions = input.UpdateExpression === undefined ? [] : parseUpdate(input.UpdateExpression, bindings);
    bindings.done();
    const table = tableOf(input.TableName);
    const old = table.get(keyOf(key));
    return { table, key: keyOf(key), old, holds: meets(when, old), result: () => result(old, actions) };
  };
  const planPut = (input: Write & { Item: Item }): Planned => {
    const item = marshalledFields(input.Item);
    for (const attribute of ['pk', 'sk', ...Object.keys(item)]) checkKeyValue(attribute, item[attribute]);
    return planned(input, item, () => ({
      next: checkItem(item, 'Item size has exceeded the maximum allowed size'),
    }));
  };
  const planUpdate = (input: Write & { Key: Key; UpdateExpression?: string }): Planned =>
    planned(input, checkKey(input.Key), (old, actions) => {
      const { next, touched } = applyUpdate(old ?? { ...input.Key }, actions);
      return {
        next: checkItem(next, 'Item size to update has exceeded the maximum allowed size'),
        touched,
      };
    });
  const planDelete = (input: Write & { Key: Key }): Planned =>
    planned(input, checkKey(input.Key), () => ({ next: undefined }));
  const planCheck = (input: Write & { Key: Key }): Planned =>
    planned(input, checkKey(input.Key), (old) => ({ next: old }));

  const apply = ({ table, key }: Planned, next: Item | undefined) => {
    if (next) table.set(key, next);
    else table.delete(key);
  };

  /** One write, and the attributes its `ReturnValues` asks for. */
  const write = (plan: Planned, returns: string | undefined, allowed: ReadonlyArray<string>) => {
    if (returns !== undefined && returns !== 'NONE' && !allowed.includes(returns))
      throw invalid('Return values set to invalid value');
    if (!plan.holds) throw conditionFailed();
    const { old } = plan;
    const { next, touched = [] } = plan.result();
    apply(plan, next);
    const some = (item: Item | undefined) =>
      item &&
      Object.fromEntries(touched.filter((k) => Object.hasOwn(item, k)).map((k) => [k, clone(item[k])]));
    return {
      Attributes:
        returns === 'ALL_NEW'
          ? next && clone(next)
          : returns === 'ALL_OLD'
            ? old && clone(old)
            : returns === 'UPDATED_NEW'
              ? some(next)
              : returns === 'UPDATED_OLD'
                ? some(old)
                : undefined,
    };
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
    readonly ConsistentRead?: boolean;
    readonly Select?: string;
    readonly ReturnConsumedCapacity?: string;
  }

  /** Items' sizes: a write replaces an item, so one that's still there has the size it had. */
  const sizes = new WeakMap<Item, number>();
  const sizeOf = (item: Item): number => {
    const known = sizes.get(item);
    if (known !== undefined) return known;
    const bytes = itemBytes(item);
    sizes.set(item, bytes);
    return bytes;
  };

  const readItems = (input: Read, scan: boolean) => {
    const pkName = input.IndexName ? `${input.IndexName}pk` : 'pk';
    const skName = input.IndexName ? `${input.IndexName}sk` : 'sk';
    if (input.Limit !== undefined && !(input.Limit >= 1))
      throw invalid(
        `Value '${input.Limit}' at 'limit' failed to satisfy constraint: greater than or equal to 1`,
      );
    if (input.IndexName && input.ConsistentRead)
      throw invalid('Consistent reads are not supported on global secondary indexes');
    const bindings = new Bindings(input);
    const keyCondition = scan ? undefined : parseCondition(input.KeyConditionExpression, bindings);
    if (!scan) checkKeyCondition(keyCondition, pkName, skName);
    const filter = parseCondition(input.FilterExpression, bindings);
    const inKey = !scan && filter && attributesIn(filter).find((a) => a === pkName || a === skName);
    if (inKey)
      throw invalid(
        `Filter Expression can only contain non-primary key attributes: Primary key attribute: ${inKey}`,
      );
    const keep = parseProjection(input.ProjectionExpression, bindings);
    bindings.done();

    const back = input.ScanIndexForward === false ? -1 : 1;
    const order = (a: Item, b: Item) =>
      scan ? byKey(a, b) : back * (compareText(String(a[skName]), String(b[skName])) || byKey(a, b));
    let items = [...tableOf(input.TableName).values()]
      .filter((i) => i[pkName] !== undefined && meets(keyCondition, i))
      .toSorted(order);
    const start = input.ExclusiveStartKey;
    if (start) {
      const attributes = new Set(['pk', 'sk', pkName, skName]);
      if (Object.keys(start).length !== attributes.size || ![...attributes].every((a) => a in start))
        throw invalid(
          "The provided starting key is invalid: it must have the size of the table's key schema",
        );
      for (const a of attributes) checkKeyValue(a, start[a]);
      if (!meets(keyCondition, start))
        throw invalid('The provided starting key is outside the range of query given the key conditions');
      // A key that's gone since is a place all the same: the read goes on from where it was.
      items = items.filter((i) => order(i, start) > 0);
    }
    // `Limit` and the page's bytes cap what's read, before the filter, as DynamoDB's do.
    const most = Math.min(items.length, input.Limit ?? Number.POSITIVE_INFINITY);
    let end = 0;
    let bytes = 0;
    for (; end < most; end++) {
      const size = sizeOf(items[end]!);
      if (end > 0 && bytes + size > PAGE_MAX_BYTES) break;
      bytes += size;
    }
    const page = items.slice(0, end);
    const last = page.at(-1);
    const out = page.filter((i) => meets(filter, i));
    // An eventually consistent read: half a unit for each 4 KB read, filtered out or not.
    const units = Math.max(1, Math.ceil(bytes / 4096)) / 2;
    return {
      ...(input.ReturnConsumedCapacity ? { ConsumedCapacity: { CapacityUnits: units } } : {}),
      Items: out.map((i) => project(i, keep)),
      Count: out.length,
      ScannedCount: page.length,
      LastEvaluatedKey:
        last && end < items.length
          ? Object.fromEntries(
              [...new Set(['pk', 'sk', pkName, skName])].filter((k) => k in last).map((k) => [k, last[k]]),
            )
          : undefined,
    };
  };

  /** Refuses more than `max` keys in one request, or one key twice. */
  const checkBatch = (keys: ReadonlyArray<string>, max: number, twice: string) => {
    if (keys.length > max) throw invalid(`Too many items requested: a request takes at most ${max}`);
    if (new Set(keys).size !== keys.length) throw invalid(twice);
  };
  const TWICE = 'Provided list of item keys contains duplicates';

  const transact = (input: {
    TransactItems: ReadonlyArray<{
      Put?: Write & { Item: Item };
      Update?: Write & { Key: Key; UpdateExpression?: string };
      Delete?: Write & { Key: Key };
      ConditionCheck?: Write & { Key: Key };
    }>;
  }) => {
    const plans = input.TransactItems.map((t) => {
      if (t.Put) return { table: t.Put.TableName, plan: planPut(t.Put) };
      if (t.Update) return { table: t.Update.TableName, plan: planUpdate(t.Update) };
      if (t.Delete) return { table: t.Delete.TableName, plan: planDelete(t.Delete) };
      if (t.ConditionCheck) return { table: t.ConditionCheck.TableName, plan: planCheck(t.ConditionCheck) };
      throw new Error('memory DynamoDB: an empty transaction item');
    });
    checkBatch(
      plans.map(({ table, plan }) => `${table}\u0000${plan.key}`),
      100,
      'Transaction request cannot include multiple operations on one item',
    );
    const results = plans.map(({ plan }) => {
      if (!plan.holds) return { code: 'ConditionalCheckFailed' };
      try {
        return { code: 'None', next: plan.result().next };
      } catch (e) {
        if (e instanceof DynamoDBServiceException) return { code: 'ValidationError', message: e.message };
        throw e;
      }
    });
    if (results.some((r) => r.code !== 'None'))
      throw new TransactionCanceledException({
        message: `Transaction cancelled, please refer cancellation reasons for specific reasons [${results.map((r) => r.code).join(', ')}]`,
        $metadata: {},
        CancellationReasons: results.map(({ code, message }) => ({
          Code: code,
          ...(message === undefined ? {} : { Message: message }),
        })),
      });
    if (results.reduce((n, { next }) => n + (next ? itemBytes(next) : 0), 0) > TRANSACTION_MAX_BYTES)
      throw invalid('Transaction request exceeds the maximum size of 4 MB');
    plans.forEach(({ plan }, i) => apply(plan, results[i]!.next));
    return {};
  };

  const send: FakeSend = (command) => {
    const input = command.input;
    const { ReturnValues: returns } = input as { readonly ReturnValues?: string };
    if (command instanceof GetCommand) return get(input);
    if (command instanceof PutCommand) return write(planPut(input), returns, ['ALL_OLD']);
    if (command instanceof UpdateCommand)
      return write(planUpdate(input), returns, ['ALL_NEW', 'ALL_OLD', 'UPDATED_NEW', 'UPDATED_OLD']);
    if (command instanceof DeleteCommand) return write(planDelete(input), returns, ['ALL_OLD']);
    if (command instanceof QueryCommand) return readItems(input, false);
    if (command instanceof ScanCommand) return readItems(input, true);
    if (command instanceof TransactWriteCommand) return transact(input);
    if (command instanceof BatchGetCommand) {
      const batch: BatchGetCommand = command;
      const asked = Object.entries(batch.input.RequestItems ?? {});
      checkBatch(
        asked.flatMap(([table, { Keys = [] }]) => Keys.map((k) => `${table}\u0000${keyOf(checkKey(k))}`)),
        100,
        TWICE,
      );
      const Responses: Record<string, Item[]> = {};
      for (const [table, { Keys = [] }] of asked) {
        Responses[table] = Keys.flatMap((Key) => {
          const { Item } = get({ TableName: table, Key });
          return Item ? [Item] : [];
        });
      }
      return { Responses, UnprocessedKeys: {} };
    }
    if (command instanceof BatchWriteCommand) {
      const batch: BatchWriteCommand = command;
      const asked = Object.entries(batch.input.RequestItems ?? {});
      checkBatch(
        asked.flatMap(([table, writes]) =>
          writes.map((w) => `${table}\u0000${keyOf(w.PutRequest?.Item ?? checkKey(w.DeleteRequest?.Key))}`),
        ),
        25,
        TWICE,
      );
      for (const [table, writes] of asked) {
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
    items: (table) => [...tableOf(table).values()].toSorted(byKey).map(clone),
    put: putItem,
    clear: () => tables.clear(),
  };
};

/**
 * The SDK's and the app config's types and doc comments, read once with
 * TypeDoc and shared by the SDK and config reference and the building-block
 * pages.
 *
 * TypeDoc finds what each entry point exports (through re-exports), the doc
 * comments, kinds, sources and inherited members; externals are excluded, so
 * Effect's base classes (`Context.Service`, `Schema.TaggedError`) add none of
 * their own members. Signatures and types are printed from the declarations'
 * source instead of TypeDoc's resolved types: in a program without an app's
 * `Register`, `QueueBody<K>` resolves to `any`, and the docs should show what
 * the code says.
 *
 * This also lays out the reference pages (which page each symbol is on, and
 * its heading's anchor), so every model URL exists before any page is
 * written; `sdk.ts` and `config.ts` render the headings in the same order.
 */
import { join } from 'node:path';
import {
  Application,
  Comment,
  type Context,
  Converter,
  DeclarationReflection,
  type ProjectReflection,
  ReferenceReflection,
  type Reflection,
  ReflectionKind,
  type SignatureReflection,
  type SomeType,
  TypeScript as ts,
} from 'typedoc';
import { pageSlugger } from '../lib/markdown.ts';
import { githubUrl, headCommit, readRepoFile, repoPath, repoRoot } from '../lib/repo.ts';
import { pageUrl, type Site } from '../lib/site.ts';

// ---------------------------------------------------------------- model

export interface SdkField {
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;
  /** Its doc comment, as Markdown. */
  readonly comment: string;
}

/** One signature of a function or method, printed, with its own doc comment. */
export interface SdkOverload {
  readonly code: string;
  readonly comment: string;
}

/** A method of a service or interface, or a class's static. */
export interface SdkMember {
  /** `send`, or `Queues.layer` for a static. */
  readonly name: string;
  readonly static: boolean;
  readonly overloads: readonly SdkOverload[];
  readonly summary: string;
  /** Its heading on the SDK reference. */
  readonly url: string;
}

export interface SdkSymbol {
  /** As exported; a namespace's members are `Platform.layer`. */
  readonly name: string;
  /** The import specifier, e.g. `@ericminassian/platform/client`. */
  readonly entry: string;
  /** Every specifier that exports it, `entry` first. */
  readonly entries: readonly string[];
  /** `class`, `function`, `interface`, `type`, `variable`, `namespace`. */
  readonly kind: string;
  /**
   * `service`: a `Context.Service`, whose methods are its `members`.
   * `error`: a `Schema.TaggedError`, whose fields are its `fields`.
   * `middleware`: an `HttpApiMiddleware.Service`.
   */
  readonly role?: 'service' | 'error' | 'middleware' | undefined;
  /** The first sentence of its doc comment. */
  readonly summary: string;
  /** Its doc comment, as Markdown. */
  readonly comment: string;
  /** Its section on the SDK reference (or, for `/config`'s exports, on the plat.config.ts reference). */
  readonly url: string;
  /** Its declaration on GitHub. */
  readonly source: string;
  /** Content path of the page it's on. */
  readonly page: string;
  /** The declaration as code: a function's signatures, `interface X<T>`, `type X = …`. */
  readonly overloads: readonly SdkOverload[];
  /** Properties: an interface's, a service's, an error's. */
  readonly fields: readonly SdkField[];
  readonly members: readonly SdkMember[];
  /** A namespace's exports. */
  readonly children: readonly SdkSymbol[];
  /** A service whose shape isn't an object literal (`CurrentUser`'s is `User`). */
  readonly shape?: string | undefined;
  /** An error's `_tag`, and the status an `HttpApi` endpoint answers with when it fails with it. */
  readonly tag?: string | undefined;
  readonly status?: number | undefined;
  /** A service `Platform.layer` provides. */
  readonly inPlatformLayer: boolean;
}

export interface ConfigField {
  /** A top-level field's name; nested rows are dotted (`dev.command`, `members[].github`). */
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;
  /** Its doc comment, as Markdown, without the "Default …" sentence. */
  readonly comment: string;
  readonly default?: string | undefined;
  /** Its row or section on the plat.config.ts reference. */
  readonly url: string;
  /** Where its value is in the config object (`['limits', 'emailsPerDay']`; `[]` for an array's items). */
  readonly path: readonly string[];
  /** The fields of its value's config type(s), flattened and dotted relative to it. */
  readonly fields: readonly ConfigField[];
  /** The named config types its value has, with their own comments: `QueueConfig` for `queues`. */
  readonly valueTypes: readonly { readonly name: string; readonly comment: string }[];
}

export interface SdkEntry {
  /** `.`, `./api`. */
  readonly subpath: string;
  readonly specifier: string;
  /** Repo path of its module. */
  readonly file: string;
  /** The module's leading comment, as Markdown, without its `CONTRACT:` note. */
  readonly comment: string;
}

export interface SdkPage {
  /** `services`, `api`; the page is `reference/sdk/<slug>.md`. */
  readonly slug: string;
  readonly path: string;
  /** The entry its symbols come from. */
  readonly entry: SdkEntry;
  /** A namespace whose exports are the page's sections (`Platform`). */
  readonly namespace?: SdkSymbol | undefined;
  /** In heading order. */
  readonly symbols: readonly SdkSymbol[];
  /** Exported by `entry`, documented on another page. */
  readonly elsewhere: readonly SdkSymbol[];
}

export interface AppConfigReference {
  /** `APP_CONFIG_FILE`'s and `AppConfig`'s comments. */
  readonly intro: string;
  readonly fieldsUrl: string;
  /** `defineApp`, `queue`, … in heading order. */
  readonly helpers: readonly SdkSymbol[];
  readonly helpersUrl: string;
}

export interface PlatformConfigReference {
  /** `platform.config.ts`'s module comment in core. */
  readonly intro: string;
  readonly fieldsUrl: string;
  /** `PlatformConfig`'s top-level fields, in declaration order, each with its section. */
  readonly fields: readonly ConfigField[];
  readonly define: SdkSymbol;
}

export interface TypesModel {
  /** Every public SDK export, keyed `<entry>#<name>`, e.g. `@ericminassian/platform#Queues`. */
  readonly sdk: ReadonlyMap<string, SdkSymbol>;
  /** `AppConfig`'s top-level fields, by name, in declaration order. */
  readonly appConfig: ReadonlyMap<string, ConfigField>;
  /** The SDK's public entry points, in `exports` order. */
  readonly entries: readonly SdkEntry[];
  /** The SDK reference's pages, in sidebar order. */
  readonly sdkPages: readonly SdkPage[];
  readonly config: AppConfigReference;
  readonly platformConfig: PlatformConfigReference;
}

// ---------------------------------------------------------------- what to read

const SDK_DIR = 'packages/sdk';
/** `exports` that are bundle entries `plat build` and `plat dev` wrap an app in, not app API. */
const BUNDLE_ENTRIES = new Set(['./server', './worker']);
const MANIFEST = 'packages/core/src/manifest.ts';
const PLATFORM_CONFIG = 'packages/core/src/config.ts';

/** The main entry's pages by what a symbol is; the other entries get a page each. */
export const MAIN_PAGES = ['services', 'server-and-worker', 'errors', 'types'] as const;
export const CONFIG_PAGE = 'reference/config.md';
export const PLATFORM_CONFIG_PAGE = 'reference/platform-config.md';

/** Widest a printed signature line gets before its parameters go one per line. */
const WIDTH = 76;

// ---------------------------------------------------------------- source text

/**
 * A node's source without comments or blank lines, its later lines dedented
 * by the indentation of the line it starts on.
 */
function source(node: ts.Node): string {
  const sf = node.getSourceFile();
  const start = node.getStart(sf);
  const end = node.getEnd();
  const cuts: (readonly [number, number])[] = [];
  const visit = (n: ts.Node): void => {
    for (const r of ts.getLeadingCommentRanges(sf.text, n.getFullStart()) ?? [])
      if (r.pos >= start && r.end <= end) cuts.push([r.pos, r.end]);
    for (const child of n.getChildren(sf)) if (!ts.isJSDoc(child)) visit(child);
  };
  visit(node);
  cuts.sort((a, b) => a[0] - b[0]);
  let text = '';
  let at = start;
  for (const [pos, stop] of cuts) {
    if (pos < at) continue;
    text += sf.text.slice(at, pos);
    at = stop;
  }
  text += sf.text.slice(at, end);
  const lineStart = sf.getPositionOfLineAndCharacter(sf.getLineAndCharacterOfPosition(start).line, 0);
  const indent = /^\s*/.exec(sf.text.slice(lineStart, start))?.[0].length ?? 0;
  return text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l, i) => i === 0 || l.trim())
    .map((l, i) => (i === 0 ? l : l.slice(Math.min(indent, l.length - l.trimStart().length))))
    .join('\n');
}

/** A printed type on one line, for a table cell. */
export const oneLine = (type: string): string =>
  type
    .replace(/^\s*\|\s*/, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/([{[(<]) /g, '$1 ')
    .replace(/[;,]\s*([}\])>])/g, ' $1')
    .replace(/\s+/g, ' ')
    .trim();

const indentLines = (text: string, by: number) =>
  text
    .split('\n')
    .map((l) => (l ? `${' '.repeat(by)}${l}` : l))
    .join('\n');

/** `name<T>(a: A, b: B): R`, with the type parameters and parameters one per line when it's long. */
function formatSignature(
  head: string,
  typeParams: readonly string[],
  params: readonly string[],
  ret: string | undefined,
): string {
  const tail = ret === undefined ? '' : `: ${ret}`;
  const tps = typeParams.length ? `<${typeParams.join(', ')}>` : '';
  const flat = `${head}${tps}(${params.join(', ')})${tail}`;
  const multiline = [...typeParams, ...params].some((p) => p.includes('\n'));
  if (!multiline && flat.split('\n')[0]!.length <= WIDTH) return flat;
  const brokenTps =
    typeParams.length && `${head}${tps}(`.length > WIDTH
      ? `<\n${typeParams.map((t) => `${indentLines(t, 2)},`).join('\n')}\n>`
      : tps;
  const brokenParams = params.length ? `\n${params.map((p) => `${indentLines(p, 2)},`).join('\n')}\n` : '';
  return `${head}${brokenTps}(${brokenParams})${tail}`;
}

type SignatureNode = ts.SignatureDeclaration;

/** A function-like node's return type: its annotation, a curried arrow's function type, or TypeDoc's. */
function returnType(node: SignatureNode, fallback: SomeType | undefined): string | undefined {
  if (node.type) return source(node.type);
  if (ts.isArrowFunction(node) && ts.isArrowFunction(node.body)) {
    const inner = node.body;
    const tps = inner.typeParameters?.length ? `<${inner.typeParameters.map(source).join(', ')}>` : '';
    const ret = returnType(inner, undefined) ?? 'unknown';
    return `${tps}(${inner.parameters.map(source).join(', ')}) => ${ret}`;
  }
  return fallback?.toString();
}

const printSignature = (head: string, node: SignatureNode, fallback: SomeType | undefined): string =>
  formatSignature(
    head,
    node.typeParameters?.map(source) ?? [],
    node.parameters.map(source),
    returnType(node, fallback),
  );

// ---------------------------------------------------------------- comments

/**
 * A comment as Markdown. The codebase indents examples instead of fencing
 * them; a paragraph whose lines are all indented becomes a `ts` block.
 */
function markdown(comment: Comment | undefined): string {
  if (!comment) return '';
  const text = Comment.combineDisplayParts(comment.summary).trim();
  return fenceExamples(text);
}

export function fenceExamples(text: string): string {
  const blocks = text.split(/\n\s*\n/);
  const out: string[] = [];
  let code: string[] = [];
  const flush = () => {
    if (!code.length) return;
    const lines = code.join('\n\n').split('\n');
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
    out.push(['```ts', ...lines.map((l) => l.slice(indent)), '```'].join('\n'));
    code = [];
  };
  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.every((l) => /^ {2,}\S/.test(l))) code.push(block);
    else {
      flush();
      out.push(block);
    }
  }
  flush();
  return out.join('\n\n');
}

/** The first sentence of some Markdown: up to a full stop outside code that ends a sentence. */
export function firstSentence(md: string): string {
  const para = (md.split(/\n\s*\n/)[0] ?? '').replace(/\s*\n\s*/g, ' ').trim();
  if (para.startsWith('```')) return '';
  let inCode = false;
  for (let i = 0; i < para.length; i++) {
    const c = para[i];
    if (c === '`') inCode = !inCode;
    else if (
      !inCode &&
      c === '.' &&
      !/\b(e\.g|i\.e)$/.test(para.slice(0, i)) &&
      (i === para.length - 1 || (/\s/.test(para[i + 1]!) && /[A-Z`]/.test(para[i + 2] ?? '')))
    )
      return para.slice(0, i + 1);
  }
  return para;
}

/** A source file's leading `/** … *\/` comment, as Markdown, without its `CONTRACT:` maintainer note. */
function moduleComment(file: string): string {
  const text = readRepoFile(file);
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(text);
  if (!m) return '';
  const body = m[1]!
    .split('\n')
    .map((l) => l.replace(/^\s*\* ?/, ''))
    .join('\n')
    .trim();
  return fenceExamples(
    body
      .split(/\n\s*\n/)
      .filter((p) => !p.startsWith('CONTRACT:'))
      .join('\n\n'),
  );
}

/**
 * Splits a config comment's "Default …" sentence off it: `3-900. Default 30.`
 * → `30` and `3-900.`.
 */
export function splitDefault(comment: string): { default?: string | undefined; comment: string } {
  const m = /(^|\s)Default:?\s+((?:[^.`]|`[^`]*`|\.(?!\s|$))+)\.(?=\s|$)/.exec(comment);
  if (!m) return { comment };
  const value = m[2]!.replace(/\s+/g, ' ').trim();
  const before = comment.slice(0, m.index).trimEnd();
  const after = comment.slice(m.index + m[0].length);
  const sep = /\n\s*\n/.test(/^\s*/.exec(after)?.[0] ?? '') ? '\n\n' : ' ';
  const rest = [before, after.trim()].filter(Boolean).join(sep);
  return { default: /^-?\d[\d,_.]*$|^(true|false)$/.test(value) ? `\`${value}\`` : value, comment: rest };
}

// ---------------------------------------------------------------- TypeDoc

interface ClassInfo {
  readonly role?: SdkSymbol['role'];
  readonly shape?: SomeType | undefined;
  readonly tag?: string | undefined;
  readonly status?: number | undefined;
}

interface Read {
  readonly project: ProjectReflection;
  /** Each reflection's declaration. */
  readonly nodes: Map<Reflection, ts.Declaration>;
  readonly signatures: Map<SignatureReflection, SignatureNode>;
  readonly classes: Map<Reflection, ClassInfo>;
  readonly modules: Map<string, DeclarationReflection>;
}

/** Calls from `extends X<A>()(b)` inward: the outer call first, `X<A>()` last. */
function heritageCalls(decl: ts.ClassDeclaration): { calls: ts.CallExpression[]; callee: string } {
  const calls: ts.CallExpression[] = [];
  let e: ts.Expression | undefined = decl.heritageClauses?.[0]?.types[0]?.expression;
  while (e && ts.isCallExpression(e)) {
    calls.push(e);
    e = e.expression;
  }
  return { calls, callee: e?.getText() ?? '' };
}

/** A class's Effect role, and what that role adds: a service's shape, an error's tag and status. */
function classInfo(context: Context, symbol: ts.Symbol): ClassInfo {
  const checker = context.checker;
  const decl = symbol.declarations?.find(ts.isClassDeclaration);
  if (!decl) return {};
  const { calls, callee } = heritageCalls(decl);
  if (callee.endsWith('TaggedError')) {
    const [tagArg, , annotations] = calls[0]?.arguments ?? [];
    const tagType = tagArg && checker.getTypeAtLocation(tagArg);
    let status: number | undefined;
    if (annotations && ts.isObjectLiteralExpression(annotations))
      for (const p of annotations.properties)
        if (
          ts.isPropertyAssignment(p) &&
          p.name.getText() === 'httpApiStatus' &&
          ts.isNumericLiteral(p.initializer)
        )
          status = Number(p.initializer.text);
    return { role: 'error', tag: tagType?.isStringLiteral() ? tagType.value : undefined, status };
  }
  if (callee.startsWith('HttpApiMiddleware.')) return { role: 'middleware' };
  // `Context.Service<Self, Shape>()`: the instance's `Service` is the shape.
  const prop = checker.getDeclaredTypeOfSymbol(symbol).getProperty('Service');
  const fromEffect = prop?.declarations?.some((d) =>
    /[\\/]node_modules[\\/]effect[\\/]/.test(d.getSourceFile().fileName),
  );
  if (!prop || !fromEffect) return {};
  const shapeType = checker.getTypeOfSymbol(prop);
  // The type argument as written, so its members keep their declared types.
  const node = calls
    .flatMap((c) => c.typeArguments ?? [])
    .find((n) => checker.getTypeFromTypeNode(n) === shapeType);
  const shape = node
    ? context.converter.convertType(context, node)
    : context.converter.convertType(context, shapeType);
  return { role: 'service', shape };
}

async function convert(files: readonly string[]): Promise<Read> {
  const app = await Application.bootstrapWithPlugins(
    {
      entryPoints: [...files],
      entryPointStrategy: 'resolve',
      // The repo is on TypeScript 7, which TypeDoc can't load; this program only needs to be read.
      skipErrorChecking: true,
      excludeExternals: true,
      excludePrivate: true,
      excludeProtected: true,
      excludeInternal: true,
      disableGit: true,
      sourceLinkTemplate: '{path}#L{line}',
      sort: ['source-order'],
      logLevel: 'Error',
      plugin: [],
      basePath: repoRoot,
      validation: { notExported: false, invalidLink: false, rewrittenLink: false, notDocumented: false },
    },
    // No readers: nothing from typedoc.json, package.json or a tsconfig in the working directory.
    [],
  );
  const base = ts.readConfigFile(join(repoRoot, 'tsconfig.base.json'), (p) => ts.sys.readFile(p)) as {
    config?: { compilerOptions?: Record<string, unknown> };
  };
  const { options } = ts.convertCompilerOptionsFromJson(base.config?.compilerOptions ?? {}, repoRoot);
  app.options.setCompilerOptions(
    files,
    { ...options, noEmit: true, declaration: false, sourceMap: false },
    undefined,
  );

  const nodes = new Map<Reflection, ts.Declaration>();
  const signatures = new Map<SignatureReflection, SignatureNode>();
  const classes = new Map<Reflection, ClassInfo>();
  const modules = new Map<string, DeclarationReflection>();
  app.converter.on(Converter.EVENT_CREATE_DECLARATION, (context, reflection) => {
    const symbol = context.getSymbolFromReflection(reflection);
    const decl = symbol?.declarations?.[0];
    if (!symbol || !decl) return;
    nodes.set(reflection, decl);
    if (reflection.kindOf(ReflectionKind.Module) && ts.isSourceFile(decl))
      modules.set(repoPath(decl.fileName), reflection);
    if (reflection.kindOf(ReflectionKind.Class)) classes.set(reflection, classInfo(context, symbol));
  });
  app.converter.on(Converter.EVENT_CREATE_SIGNATURE, (_context, reflection, node) => {
    if (node && !ts.isIndexSignatureDeclaration(node) && !ts.isJSDocSignature(node))
      signatures.set(reflection, node);
  });
  const project = await app.convert();
  if (!project)
    throw new Error('TypeDoc could not read the SDK; set logLevel to Info in types.ts to see why');
  return { project, nodes, signatures, classes, modules };
}

// ---------------------------------------------------------------- symbols

const KINDS: [ReflectionKind, string][] = [
  [ReflectionKind.Class, 'class'],
  [ReflectionKind.Function, 'function'],
  [ReflectionKind.Interface, 'interface'],
  [ReflectionKind.TypeAlias, 'type'],
  [ReflectionKind.Variable, 'variable'],
  [ReflectionKind.Namespace, 'namespace'],
];
const kindName = (r: Reflection) =>
  KINDS.find(([k]) => r.kindOf(k))?.[1] ?? ReflectionKind[r.kind].toLowerCase();

/** A symbol while it's being read: mutable until laid out. */
interface Draft {
  name: string;
  /** The value's reflection when a name is both (`User`: the schema and its type), else the one. */
  reflection: DeclarationReflection;
  other?: DeclarationReflection;
  file: string;
  line: number;
  entries: string[];
  kind: string;
  role?: SdkSymbol['role'];
  comment: string;
  overloads: SdkOverload[];
  fields: SdkField[];
  members: (Omit<SdkMember, 'url'> & { url: string; where: string })[];
  children: Draft[];
  shape?: string;
  tag?: string;
  status?: number;
  inPlatformLayer: boolean;
  page: string;
  url: string;
}

/** Whether a property is a nominal brand (`unique symbol`), which never holds data. */
function isBrand(read: Read, r: Reflection): boolean {
  const decl = read.nodes.get(r);
  return Boolean(
    decl &&
    (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) &&
    decl.type &&
    ts.isTypeOperatorNode(decl.type) &&
    decl.type.operator === ts.SyntaxKind.UniqueKeyword,
  );
}

/** A property's type as declared, else TypeDoc's. */
function propertyType(read: Read, r: DeclarationReflection): string {
  const decl = read.nodes.get(r);
  const node =
    decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) ? decl.type : undefined;
  return node ? source(node) : (r.type?.toString() ?? 'unknown');
}

const isSymbolKeyed = (r: Reflection) => r.name.startsWith('[');

function field(read: Read, r: DeclarationReflection): SdkField {
  return {
    name: r.name,
    type: propertyType(read, r),
    optional: r.flags.isOptional,
    comment: markdown(r.comment),
  };
}

/** A method's (or function's) overloads, printed with `head` before each name. */
function overloads(read: Read, r: DeclarationReflection, head: string): SdkOverload[] {
  return (r.signatures ?? []).map((s) => {
    const node = read.signatures.get(s);
    const code = node
      ? printSignature(`${head}${r.name}`, node, s.type)
      : `${head}${r.name}(${(s.parameters ?? []).map((p) => `${p.name}: ${p.type?.toString() ?? 'unknown'}`).join(', ')}): ${s.type?.toString() ?? 'unknown'}`;
    return { code, comment: markdown(s.comment ?? r.comment) };
  });
}

/** A property, static or not, as a member: `static readonly layer: Layer.Layer<Queues>`. */
function propertyOverload(read: Read, r: DeclarationReflection, head: string): SdkOverload {
  const mods = [r.flags.isStatic ? 'static ' : '', r.flags.isReadonly ? 'readonly ' : ''].join('');
  return {
    code: `${mods}${head}${r.name}${r.flags.isOptional ? '?' : ''}: ${propertyType(read, r)}`,
    comment: markdown(r.comment),
  };
}

const sourceOf = (r: Reflection & { sources?: DeclarationReflection['sources'] }) => {
  const s = r.sources?.[0];
  return { file: s ? repoPath(s.fullFileName) : '', line: s?.line ?? 0 };
};

/** Members and fields of a container (an interface, a service's shape, a class). */
function readMembers(read: Read, children: readonly DeclarationReflection[], owner: string) {
  const fields: SdkField[] = [];
  const members: Draft['members'] = [];
  for (const c of children) {
    if (isSymbolKeyed(c) || c.kindOf(ReflectionKind.Constructor) || isBrand(read, c)) continue;
    const isStatic = c.flags.isStatic;
    const name = isStatic ? `${owner}.${c.name}` : c.name;
    const { file, line } = sourceOf(c);
    const at = `${file}:${line} ${owner}.${c.name}`;
    if (c.kindOf(ReflectionKind.Method)) {
      const o = overloads(read, c, isStatic ? 'static ' : '');
      members.push({
        name,
        static: isStatic,
        overloads: o,
        summary: firstSentence(o.find((x) => x.comment)?.comment ?? ''),
        url: '',
        where: at,
      });
    } else if (isStatic) {
      const o = [propertyOverload(read, c, '')];
      members.push({
        name,
        static: true,
        overloads: o,
        summary: firstSentence(o[0]!.comment),
        url: '',
        where: at,
      });
    } else if (c.kindOf(ReflectionKind.Property | ReflectionKind.Accessor)) fields.push(field(read, c));
  }
  return { fields, members };
}

/** The `interface X<T> extends Y` line. */
function interfaceHead(decl: ts.Declaration | undefined, name: string): string {
  if (!decl || !ts.isInterfaceDeclaration(decl)) return `interface ${name}`;
  const tps = decl.typeParameters?.length ? `<${decl.typeParameters.map(source).join(', ')}>` : '';
  const heritage = decl.heritageClauses?.map(source).join(' ');
  return `interface ${name}${tps}${heritage ? ` ${heritage}` : ''}`;
}

function typeAliasCode(decl: ts.Declaration | undefined, r: DeclarationReflection, name: string): string {
  if (!decl || !ts.isTypeAliasDeclaration(decl)) return `type ${name} = ${r.type?.toString() ?? 'unknown'}`;
  const tps = decl.typeParameters?.length ? `<${decl.typeParameters.map(source).join(', ')}>` : '';
  return `type ${name}${tps} = ${source(decl.type)}`;
}

/** A variable: its annotation, a short initializer as written, else TypeDoc's type. */
function variableCode(decl: ts.Declaration | undefined, r: DeclarationReflection, name: string): string {
  if (decl && ts.isVariableDeclaration(decl)) {
    if (decl.type) return `const ${name}: ${source(decl.type)}`;
    if (decl.initializer) {
      const init = source(decl.initializer);
      if (init.split('\n').length <= 12) return `const ${name} = ${init}`;
    }
  }
  return `const ${name}: ${r.type?.toString() ?? 'unknown'}`;
}

function readDraft(read: Read, r: DeclarationReflection, name: string, entry: string): Draft {
  const { file, line } = sourceOf(r);
  const decl = read.nodes.get(r);
  const info = read.classes.get(r) ?? {};
  const draft: Draft = {
    name,
    reflection: r,
    file,
    line,
    entries: [entry],
    kind: kindName(r),
    role: info.role,
    comment: markdown(r.comment ?? r.signatures?.find((s) => s.comment)?.comment),
    overloads: [],
    fields: [],
    members: [],
    children: [],
    tag: info.tag,
    status: info.status,
    inPlatformLayer: false,
    page: '',
    url: '',
  };
  const own = (r.children ?? []).filter((c) => !c.inheritedFrom || draft.role === 'error');
  if (r.kindOf(ReflectionKind.Function)) draft.overloads = overloads(read, r, 'function ');
  else if (r.kindOf(ReflectionKind.Variable))
    draft.overloads = [{ code: variableCode(decl, r, r.name), comment: '' }];
  else if (r.kindOf(ReflectionKind.TypeAlias)) {
    draft.overloads = [{ code: typeAliasCode(decl, r, r.name), comment: '' }];
    // An object type's members, also as part of an intersection (`{ layer } & AppWorkerHandlers<…>`).
    const parts = r.type?.type === 'intersection' ? r.type.types : r.type ? [r.type] : [];
    const children = parts.flatMap((t) => (t.type === 'reflection' ? (t.declaration.children ?? []) : []));
    if (children.length) Object.assign(draft, readMembers(read, children, name));
  } else if (r.kindOf(ReflectionKind.Interface)) {
    const head = interfaceHead(decl, r.name);
    // `interface X` alone says nothing the heading doesn't.
    if (head !== `interface ${r.name}`) draft.overloads = [{ code: head, comment: '' }];
    Object.assign(draft, readMembers(read, own, name));
  } else if (r.kindOf(ReflectionKind.Class)) {
    if (info.role === 'middleware' && decl)
      draft.overloads = [{ code: source(decl).replace(/^export\s+(default\s+)?/, ''), comment: '' }];
    const statics = readMembers(
      read,
      own.filter((c) => c.flags.isStatic),
      name,
    );
    if (info.role === 'service') {
      const shape = info.shape;
      if (shape?.type === 'reflection' && shape.declaration.children) {
        const m = readMembers(read, shape.declaration.children, name);
        draft.fields = m.fields;
        draft.members = [...m.members, ...statics.members];
      } else {
        draft.shape = shape?.toString();
        draft.members = statics.members;
      }
    } else {
      const instance = readMembers(
        read,
        own.filter((c) => !c.flags.isStatic),
        name,
      );
      draft.fields = instance.fields;
      draft.members = [...instance.members, ...statics.members];
    }
  }
  return draft;
}

/** Folds a type that shares a value's name into it (`const User = Schema.Struct(…)`, `type User = typeof User.Type`). */
function merge(value: Draft, type: Draft): void {
  value.other = type.reflection;
  value.overloads = [...value.overloads, ...type.overloads];
  if (!value.comment) value.comment = type.comment;
  if (!value.fields.length) value.fields = type.fields;
}

// ---------------------------------------------------------------- config types

/** Core's modules whose types the config references document. */
const CONFIG_TYPE_FILES = new Set([MANIFEST, PLATFORM_CONFIG, 'packages/core/src/hosts.ts']);

interface ConfigReader {
  readonly read: Read;
  readonly site: Site;
  /** Declarations already reported, so a field inherited by several types is one gap. */
  readonly reported: Set<string>;
  /** Every named config type each field's value reaches, nested fields' included. */
  readonly uses: WeakMap<ConfigField, Set<string>>;
}

interface ConfigValue {
  readonly fields: ConfigField[];
  /** Named types the value has directly (not inside another named type). */
  readonly valueTypes: { name: string; comment: string }[];
  readonly uses: Set<string>;
}

/**
 * The fields a config value has, read through unions, intersections, arrays,
 * index signatures and named types in core's config modules. Named types
 * without fields (a payload marker like `ChannelConfig`) only lend their name.
 * Rows are named `prefix` + field (`dev.command`, `members[].github`).
 */
function configValue(
  cr: ConfigReader,
  type: SomeType | undefined,
  prefix: string,
  path: readonly string[],
  url: string,
  seen: ReadonlySet<Reflection>,
  direct = true,
): ConfigValue {
  const out: ConfigValue = { fields: [], valueTypes: [], uses: new Set() };
  const add = (more: ConfigValue) => {
    for (const f of more.fields) if (!out.fields.some((g) => g.name === f.name)) out.fields.push(f);
    for (const v of more.valueTypes)
      if (!out.valueTypes.some((w) => w.name === v.name)) out.valueTypes.push(v);
    for (const u of more.uses) out.uses.add(u);
  };
  const fromChildren = (children: readonly DeclarationReflection[], inner: ReadonlySet<Reflection>) => {
    for (const c of children) {
      if (isSymbolKeyed(c) || !c.kindOf(ReflectionKind.Property)) continue;
      const f = configField(cr, c, `${prefix}${c.name}`, [...path, c.name], url, inner);
      for (const u of cr.uses.get(f) ?? []) out.uses.add(u);
      add({ fields: [f, ...f.fields], valueTypes: [], uses: new Set() });
    }
  };
  if (!type) return out;
  if (type.type === 'union' || type.type === 'intersection')
    for (const t of type.types) add(configValue(cr, t, prefix, path, url, seen, direct));
  else if (type.type === 'array')
    add(
      configValue(
        cr,
        type.elementType,
        // A list's items: `members[].github`, or just `github` in the list's own table.
        prefix ? `${prefix.replace(/\.$/, '')}[].` : '',
        [...path, '[]'],
        url,
        seen,
        direct,
      ),
    );
  else if (type.type === 'typeOperator') add(configValue(cr, type.target, prefix, path, url, seen, direct));
  else if (type.type === 'reflection') {
    const d = type.declaration;
    if (d.children?.length) fromChildren(d.children, seen);
    for (const s of d.indexSignatures ?? []) add(configValue(cr, s.type, prefix, path, url, seen, direct));
  } else if (type.type === 'reference') {
    const target = type.reflection;
    if (!(target instanceof DeclarationReflection) || seen.has(target)) return out;
    if (!CONFIG_TYPE_FILES.has(sourceOf(target).file)) return out;
    out.uses.add(target.name);
    if (direct) out.valueTypes.push({ name: target.name, comment: markdown(target.comment) });
    const inner = new Set(seen).add(target);
    if (target.kindOf(ReflectionKind.Interface)) {
      const children = target.children ?? [];
      fromChildren(
        [...children.filter((c) => !c.inheritedFrom), ...children.filter((c) => c.inheritedFrom)],
        inner,
      );
    } else if (target.kindOf(ReflectionKind.TypeAlias))
      add(configValue(cr, target.type, prefix, path, url, inner, false));
  }
  // Other types (strings, literals, generics like `Record<…>`) have no fields to list.
  return out;
}

/**
 * A config field and the fields of its value. `nested` names those rows:
 * `full` dots them onto this field's name (one table for everything), else
 * they're relative to it (a table in the field's own section).
 */
function configField(
  cr: ConfigReader,
  r: DeclarationReflection,
  name: string,
  path: readonly string[],
  url: string,
  seen: ReadonlySet<Reflection>,
  nested: 'full' | 'relative' = 'full',
): ConfigField {
  const comment = markdown(r.comment);
  const { file, line } = sourceOf(r);
  const at = `${file}:${line} ${r.name}`;
  if (!comment && !cr.reported.has(at)) {
    cr.reported.add(at);
    cr.site.gap(
      `${file}:${line} ${path.join('.').replaceAll('.[]', '[]')}`,
      'the config field has no doc comment',
    );
  }
  const { default: def, comment: rest } = splitDefault(comment);
  const value = configValue(cr, r.type, nested === 'full' ? `${name}.` : '', path, url, seen);
  const f: ConfigField = {
    name,
    type: oneLine(propertyType(cr.read, r)),
    optional: r.flags.isOptional,
    comment: rest,
    default: def,
    url,
    path,
    // Each row's own nested rows follow it, so one level of the list is every row.
    fields: value.fields.map((g) => ({ ...g, fields: [] })),
    valueTypes: value.valueTypes,
  };
  cr.uses.set(f, value.uses);
  return f;
}

// ---------------------------------------------------------------- reading

export async function readTypes(site: Site): Promise<TypesModel> {
  const pkg = JSON.parse(readRepoFile(`${SDK_DIR}/package.json`)) as {
    name: string;
    exports: Record<string, string>;
  };
  const entries: SdkEntry[] = Object.entries(pkg.exports)
    .filter(([subpath]) => !BUNDLE_ENTRIES.has(subpath))
    .map(([subpath, target]) => {
      const file = join(SDK_DIR, target).split('\\').join('/');
      return {
        subpath,
        specifier: subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`,
        file,
        comment: moduleComment(file),
      };
    });
  const main = entries.find((e) => e.subpath === '.');
  if (!main) throw new Error(`${SDK_DIR}/package.json exports no "."`);
  const read = await convert(
    [...entries.map((e) => e.file), MANIFEST, PLATFORM_CONFIG].map((f) => join(repoRoot, f)),
  );
  const module = (file: string) => {
    const m = read.modules.get(file);
    if (!m) throw new Error(`TypeDoc produced no module for ${file}`);
    return m;
  };

  // Every export of every entry: one draft per declaration, with each entry that exports it.
  const drafts = new Map<string, Draft>();
  const collect = (
    children: readonly DeclarationReflection[] | undefined,
    entry: string,
    prefix: string,
    into?: Draft,
  ) => {
    for (const child of children ?? []) {
      const target = child instanceof ReferenceReflection ? child.getTargetReflectionDeep() : child;
      if (!(target instanceof DeclarationReflection)) continue;
      const name = `${prefix}${child.name}`;
      const key = `${sourceOf(target).file}#${name}`;
      const known = drafts.get(key);
      if (!known) {
        const draft = readDraft(read, target, name, entry);
        drafts.set(key, draft);
        into?.children.push(draft);
        if (target.kindOf(ReflectionKind.Namespace)) collect(target.children, entry, `${name}.`, draft);
        continue;
      }
      if (!known.entries.includes(entry)) known.entries.push(entry);
      if (known.reflection === target || known.other === target) continue;
      // A value and a type of the same name: one symbol, the value's.
      const draft = readDraft(read, target, name, entry);
      if (target.kindOf(ReflectionKind.TypeAlias | ReflectionKind.Interface)) merge(known, draft);
      else {
        merge(draft, known);
        draft.entries = known.entries;
        drafts.set(key, draft);
        if (into) into.children.splice(into.children.indexOf(known), 1, draft);
      }
    }
  };
  for (const e of entries) collect(module(e.file).children, e.specifier, '');

  // The code's gaps: exports and methods without a doc comment.
  for (const d of drafts.values()) {
    if (!d.comment) site.gap(`${d.file}:${d.line} ${d.name}`, 'the export has no doc comment');
    for (const m of d.members)
      if (!m.overloads.some((o) => o.comment))
        site.gap(
          m.where,
          m.static ? 'the static member has no doc comment' : 'the method has no doc comment',
        );
  }

  // The services `Platform.layer` provides: `Platform.Services`'s members.
  const provided = new Set<Reflection>();
  const walk = (t: SomeType | undefined): void => {
    if (t?.type === 'union') t.types.forEach(walk);
    else if (t?.type === 'reference' && t.reflection) provided.add(t.reflection);
  };
  walk([...drafts.values()].find((d) => d.name === 'Platform.Services')?.reflection.type);
  for (const d of drafts.values()) d.inPlatformLayer = d.role === 'service' && provided.has(d.reflection);

  const config = layoutConfig(read, site, drafts);
  const pages = layoutSdk(entries, main, drafts);

  const ref = headCommit();
  const finished = new Map<Draft, SdkSymbol>();
  const finish = (d: Draft): SdkSymbol => {
    const done = finished.get(d);
    if (done) return done;
    const symbol: SdkSymbol = {
      name: d.name,
      entry: d.entries[0]!,
      entries: d.entries,
      kind: d.kind,
      role: d.role,
      summary: firstSentence(d.comment),
      comment: d.comment,
      url: d.url,
      source: d.file ? githubUrl(d.file, d.line, ref) : '',
      page: d.page,
      overloads: d.overloads,
      fields: d.fields,
      members: d.members.map(({ where: _where, ...m }) => m),
      children: d.children.map(finish),
      shape: d.shape,
      tag: d.tag,
      status: d.status,
      inPlatformLayer: d.inPlatformLayer,
    };
    finished.set(d, symbol);
    return symbol;
  };

  const sdk = new Map<string, SdkSymbol>();
  for (const d of drafts.values()) for (const e of d.entries) sdk.set(`${e}#${d.name}`, finish(d));

  return {
    sdk,
    appConfig: config.appConfig,
    entries,
    sdkPages: pages.map((p) => ({
      ...p,
      namespace: p.namespace && finish(p.namespace),
      symbols: p.symbols.map(finish),
      elsewhere: p.elsewhere.map(finish),
    })),
    config: { ...config.app, helpers: config.app.helpers.map(finish) },
    platformConfig: { ...config.platform, define: finish(config.platform.define) },
  };
}

// ---------------------------------------------------------------- layout

const RANK: Record<string, number> = {
  class: 0,
  namespace: 1,
  function: 2,
  variable: 2,
  interface: 3,
  type: 3,
};
const byKindThenName = (a: Draft, b: Draft) =>
  (RANK[a.kind] ?? 4) - (RANK[b.kind] ?? 4) || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });

interface DraftPage {
  slug: string;
  path: string;
  entry: SdkEntry;
  namespace?: Draft;
  symbols: Draft[];
  elsewhere: Draft[];
}

/**
 * Which page each symbol is on: errors on Errors; `/config`'s exports on the
 * plat.config.ts reference (`layoutConfig`); the rest with the entry whose
 * module declares them, else the main entry, else the first entry exporting
 * them. The main entry's are split by what they are, and each namespace it
 * exports gets a page of its own. Then each heading's anchor, in the order
 * `sdk.ts` writes them: a symbol, its members, a namespace's exports.
 */
function layoutSdk(entries: readonly SdkEntry[], main: SdkEntry, drafts: Map<string, Draft>): DraftPage[] {
  const pages = new Map<string, DraftPage>();
  const page = (slug: string, entry: SdkEntry): DraftPage => {
    let p = pages.get(slug);
    if (!p)
      pages.set(slug, (p = { slug, path: `reference/sdk/${slug}.md`, entry, symbols: [], elsewhere: [] }));
    return p;
  };
  const top = [...drafts.values()].filter((d) => !d.name.includes('.'));
  const namespaces: string[] = [];
  for (const d of top) {
    if (d.page) continue;
    const home =
      entries.find((e) => e.file === d.file && d.entries.includes(e.specifier)) ??
      (d.entries.includes(main.specifier) ? main : entries.find((e) => e.specifier === d.entries[0])!);
    d.entries = [home.specifier, ...d.entries.filter((e) => e !== home.specifier)];
    let p: DraftPage;
    if (d.role === 'error') p = page('errors', main);
    else if (home !== main) p = page(home.subpath.slice(2), home);
    else if (d.kind === 'namespace') {
      p = page(d.name.toLowerCase(), main);
      p.namespace = d;
      namespaces.push(p.slug);
    } else if (d.kind === 'class') p = page('services', main);
    else if (d.kind === 'function' || d.kind === 'variable') p = page('server-and-worker', main);
    else p = page('types', main);
    if (p.namespace === d) p.symbols.push(...d.children);
    else p.symbols.push(d);
    d.page = p.path;
  }
  for (const p of pages.values()) {
    p.symbols = p.symbols.toSorted(byKindThenName);
    if (p.entry !== main)
      p.elsewhere = top
        .filter((d) => d.page !== p.path && d.entries.includes(p.entry.specifier))
        .toSorted(byKindThenName);
  }
  for (const p of pages.values()) {
    const slug = pageSlugger();
    const base = pageUrl(p.path);
    const place = (d: Draft) => {
      d.page = p.path;
      d.url = `${base}#${slug(d.name)}`;
      for (const m of d.members) m.url = `${base}#${slug(m.name)}`;
      for (const c of d.children) place(c);
    };
    if (p.namespace) Object.assign(p.namespace, { page: p.path, url: base });
    for (const d of p.symbols) place(d);
  }
  const order = [
    'services',
    ...namespaces,
    'server-and-worker',
    ...entries.filter((e) => e !== main).map((e) => e.subpath.slice(2)),
    'errors',
    'types',
  ];
  return order.flatMap((slug) => pages.get(slug) ?? []).filter((p) => p.symbols.length);
}

/**
 * The plat.config.ts reference: `## Fields`, a `## <field>` per `AppConfig`
 * field, then `## Helpers` with a `### <helper>` each; `config.ts` writes
 * them in that order. The types `/config` exports link to the first field
 * whose value has them. The platform.config.ts reference is laid out the same
 * way, with `## definePlatformConfig` last.
 */
function layoutConfig(read: Read, site: Site, drafts: Map<string, Draft>) {
  const find = (file: string, name: string) => {
    const r = read.modules.get(file)?.children?.find((c) => c.name === name);
    if (!(r instanceof DeclarationReflection)) throw new Error(`TypeDoc found no ${name} in ${file}`);
    return r;
  };
  const cr: ConfigReader = { read, site, reported: new Set(), uses: new WeakMap() };

  const appConfig = find(MANIFEST, 'AppConfig');
  const base = pageUrl(CONFIG_PAGE);
  const slug = pageSlugger();
  const fieldsUrl = `${base}#${slug('Fields')}`;
  const fields = new Map<string, ConfigField>();
  for (const c of appConfig.children ?? []) {
    if (!c.kindOf(ReflectionKind.Property)) continue;
    const f = configField(
      cr,
      c,
      c.name,
      [c.name],
      `${base}#${slug(c.name)}`,
      new Set([appConfig]),
      'relative',
    );
    fields.set(c.name, f);
  }
  const helpersUrl = `${base}#${slug('Helpers')}`;
  const declared = [...drafts.values()].filter((d) => d.file === MANIFEST);
  const helpers = declared.filter((d) => d.kind === 'function').toSorted((a, b) => a.line - b.line);
  for (const h of helpers) Object.assign(h, { page: CONFIG_PAGE, url: `${base}#${slug(h.name)}` });
  for (const d of declared) {
    if (d.kind === 'function') continue;
    const user = [...fields.values()].find((f) => cr.uses.get(f)?.has(d.name));
    Object.assign(d, {
      page: CONFIG_PAGE,
      url: d.name === 'AppConfig' ? fieldsUrl : (user?.url ?? fieldsUrl),
    });
  }

  const platformConfig = find(PLATFORM_CONFIG, 'PlatformConfig');
  const platformBase = pageUrl(PLATFORM_CONFIG_PAGE);
  const platformSlug = pageSlugger();
  const platformFieldsUrl = `${platformBase}#${platformSlug('Fields')}`;
  const platformFields = (platformConfig.children ?? [])
    .filter((c) => c.kindOf(ReflectionKind.Property))
    .map((c) => {
      const url = `${platformBase}#${platformSlug(c.name)}`;
      return configField(cr, c, c.name, [c.name], url, new Set([platformConfig]), 'relative');
    });
  const defineReflection = find(PLATFORM_CONFIG, 'definePlatformConfig');
  const define = readDraft(read, defineReflection, defineReflection.name, '@ericminassian/platform-core');
  Object.assign(define, { page: PLATFORM_CONFIG_PAGE, url: `${platformBase}#${platformSlug(define.name)}` });
  if (!define.comment)
    site.gap(`${define.file}:${define.line} ${define.name}`, 'the export has no doc comment');

  const fileConst = find(MANIFEST, 'APP_CONFIG_FILE');
  return {
    appConfig: fields,
    app: {
      intro: [markdown(fileConst.comment), markdown(appConfig.comment)].filter(Boolean).join('\n\n'),
      fieldsUrl,
      helpers,
      helpersUrl,
    },
    platform: {
      intro: moduleComment(PLATFORM_CONFIG),
      fieldsUrl: platformFieldsUrl,
      fields: platformFields,
      define,
    },
  };
}

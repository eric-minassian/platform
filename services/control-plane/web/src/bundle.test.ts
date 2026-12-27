import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from '@effect/vitest';
import { build, parseSync, Visitor } from 'vite';
import { vi } from 'vitest';

/** The built console: each script with what it imports, and each stylesheet. */
type Script = {
  readonly file: string;
  readonly code: string;
  readonly imports: ReadonlyArray<string>;
  readonly css: ReadonlyArray<string>;
  /** Its modules, from `src/`. */
  readonly modules: ReadonlyArray<string>;
};
const scripts = new Map<string, Script>();
const sheets = new Map<string, string>();

const src = fileURLToPath(new URL('.', import.meta.url));

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const built = await build({
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    build: { write: false },
  });
  vi.unstubAllEnvs();
  if (Array.isArray(built) || !('output' in built)) throw new Error('Expected one build');
  for (const file of built.output) {
    if (file.type === 'chunk')
      scripts.set(file.fileName, {
        file: file.fileName,
        code: file.code,
        imports: file.imports,
        css: [...(file.viteMetadata?.importedCss ?? [])],
        modules: Object.entries(file.modules)
          .filter(([id, module]) => id.startsWith(src) && module.renderedLength > 0)
          .map(([id]) => id.slice(src.length)),
      });
    else if (file.fileName.endsWith('.css')) sheets.set(file.fileName, String(file.source));
  }
}, 60_000);

/** The scripts read when one of these modules is: theirs, and what those import. */
const readWith = (...modules: ReadonlyArray<string>) => {
  const read = new Set<Script>();
  const add = (script: Script | undefined) => {
    if (script === undefined || read.has(script)) return;
    read.add(script);
    for (const file of script.imports) add(scripts.get(file));
  };
  for (const module of modules) {
    const script = [...scripts.values()].find((one) => one.modules.includes(module));
    if (script === undefined) throw new Error(`No script has ${module}`);
    add(script);
  }
  return [...read];
};
const sheetsOf = (read: ReadonlyArray<Script>) => [...new Set(read.flatMap((script) => script.css))];

/** The class names a stylesheet has rules for. */
const classesIn = (file: string) =>
  new Set([...sheets.get(file)!.matchAll(/\.(-?[a-z][\w-]*)(?=[^{}]*\{)/gi)].map((name) => name[1]!));

/** The words of a script's strings, its class names among them. */
const wordsIn = (script: Script) => {
  const words = new Set<string>();
  const add = (text: string) => {
    for (const word of text.split(/\s+/)) words.add(word);
  };
  new Visitor({
    Literal: (node) => {
      if (typeof node.value === 'string') add(node.value);
    },
    TemplateElement: (node) => add(node.value.cooked ?? ''),
  }).visit(parseSync(script.file, script.code).program);
  return words;
};
const found = new Map<string, ReadonlySet<string>>();
/** What `find` reads from a file, kept: most pages share most of their files. */
const once = (file: string, find: () => ReadonlySet<string>) => {
  const names = found.get(file) ?? find();
  found.set(file, names);
  return names;
};

const kib = (texts: ReadonlyArray<string>) =>
  texts.reduce((sum, text) => sum + gzipSync(text).length, 0) / 1024;
const sizes = (read: ReadonlyArray<Script>) => ({
  js: kib(read.map((script) => script.code)),
  css: kib(sheetsOf(read).map((file) => sheets.get(file)!)),
});

const LOGIN = ['main.ts', 'pages/LoginPage.ts'];
const SHELL = ['main.ts', 'shell/SignedIn.ts'];

/** What loads once the shell stands: each page, and the shell's own later parts. */
const LATER = [
  ...Object.keys(import.meta.glob('./pages/**/*Page.ts')).map((path) => path.slice('./'.length)),
  'shell/CommandPalette.ts',
  'shell/HelpDialog.ts',
  'shell/ItemSwitcher.ts',
];

describe('the built console', () => {
  // Room for a few more features, not for a page's queries or its stylesheet: one that the shell reaches
  // is read before anyone's first page is drawn.
  it('reads what every page needs, and no page’s own code, before the first one', () => {
    const login = sizes(readWith(...LOGIN));
    expect(login.js).toBeLessThan(205);
    expect(login.css).toBeLessThan(16);
    const shell = sizes(readWith(...SHELL));
    expect(shell.js).toBeLessThan(320);
    expect(shell.css).toBeLessThan(26);
  });

  it('reads none of the shell to sign in', () => {
    expect(
      readWith(...LOGIN)
        .flatMap((script) => script.modules)
        .filter((module) => module.startsWith('shell/SignedIn')),
    ).toEqual([]);
  });

  it.each(LATER)('%s brings the sheets of what it draws', (page) => {
    const login = page === LOGIN[1];
    const scriptsRead = readWith(...(login ? LOGIN : [...SHELL, page]));
    const brought = new Set(sheetsOf(scriptsRead));
    const styled = new Set([...brought].flatMap((file) => [...once(file, () => classesIn(file))]));
    // Names of one word are left out: the code says `chart` and `card` for more than a class. So are the
    // shared parts on the sign-in page, which draws few of them.
    const unstyled = [...sheets.keys()]
      .filter((file) => !brought.has(file))
      .flatMap((file) => [...once(file, () => classesIn(file))])
      .filter(
        (name) =>
          name.includes('-') &&
          !styled.has(name) &&
          scriptsRead.some(
            (script) =>
              (!login || script.modules.includes(page)) && once(script.file, () => wordsIn(script)).has(name),
          ),
      );
    expect(unstyled).toEqual([]);
  });
});

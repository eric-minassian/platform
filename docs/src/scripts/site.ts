/**
 * The few behaviors the pages have without React: the phone menu, the
 * outline following the reader, copy buttons on code, tabs, and the
 * changelog's filters. Each finds its markup and does nothing without it.
 */

function phoneMenu() {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[data-nav]');
  if (!dialog) return;
  for (const b of document.querySelectorAll('[data-open-nav]'))
    b.addEventListener('click', () => dialog.showModal());
  dialog.addEventListener('click', (e) => {
    // A click on the backdrop (the dialog itself, outside its panel) or on a link closes it.
    if (e.target === dialog || (e.target as Element).closest('a')) dialog.close();
  });
  // The search button inside the menu opens the palette over a closed menu.
  for (const b of dialog.querySelectorAll('[data-open-search]'))
    b.addEventListener('click', () => dialog.close());
}

function outline() {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('[data-toc] a[href^="#"]')];
  if (!links.length) return;
  const targets = links.flatMap((a) => {
    const el = document.getElementById(decodeURIComponent(a.hash.slice(1)));
    return el ? [{ a, el }] : [];
  });
  const mark = () => {
    // The last heading above a line a fifth of the way down the window is the one being read.
    const line = window.innerHeight / 5;
    let current = targets[0];
    for (const t of targets) if (t.el.getBoundingClientRect().top <= line) current = t;
    for (const t of targets) t.a.toggleAttribute('aria-current', t === current);
    if (current) current.a.setAttribute('aria-current', 'true');
  };
  mark();
  document.addEventListener('scroll', () => requestAnimationFrame(mark), { passive: true });
}

function copyButtons() {
  // Not inside a figure: an island's own markup must stay as React rendered it, or it won't hydrate.
  for (const pre of document.querySelectorAll<HTMLPreElement>('.prose pre:not(.not-prose *)')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pd-copy';
    button.textContent = 'Copy';
    button.addEventListener('click', () => {
      const text = pre.querySelector('code')?.innerText ?? pre.innerText;
      const copied = async () => {
        try {
          await navigator.clipboard.writeText(text);
          button.textContent = 'Copied';
          setTimeout(() => (button.textContent = 'Copy'), 1500);
        } catch {
          button.textContent = 'Select and copy';
        }
      };
      void copied();
    });
    pre.append(button);
  }
}

/** `<pd-tabs>` around `<section data-tab="Label">`s: a tab list, one panel shown at a time. */
function tabs() {
  let n = 0;
  for (const root of document.querySelectorAll('pd-tabs')) {
    const panels = [...root.querySelectorAll<HTMLElement>(':scope > section[data-tab]')];
    if (panels.length < 2) continue;
    const list = document.createElement('div');
    list.className = 'pd-tablist';
    list.setAttribute('role', 'tablist');
    const buttons = panels.map((panel, i) => {
      const id = `pd-tab-${++n}`;
      panel.id = `${id}-panel`;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', id);
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', panel.id);
      b.textContent = panel.dataset.tab ?? `Tab ${i + 1}`;
      list.append(b);
      return b;
    });
    const select = (i: number) =>
      buttons.forEach((b, j) => {
        b.setAttribute('aria-selected', String(i === j));
        b.tabIndex = i === j ? 0 : -1;
        panels[j]!.hidden = i !== j;
      });
    buttons.forEach((b, i) => {
      b.addEventListener('click', () => select(i));
      b.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const next = (i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length;
        select(next);
        buttons[next]!.focus();
      });
    });
    root.prepend(list);
    // A link to a heading inside a tab opens that tab.
    const hash = decodeURIComponent(location.hash.slice(1));
    const withHash = hash ? panels.findIndex((p) => p.querySelector(`[id="${CSS.escape(hash)}"]`)) : -1;
    select(Math.max(0, withHash));
  }
}

function changelogFilter() {
  const root = document.querySelector('.pd-changelog-filter');
  if (!root) return;
  const state: Record<string, string> = { scope: 'all', kind: 'all' };
  root.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-filter]');
    if (!b) return;
    state[b.dataset.filter!] = b.dataset.value!;
    for (const other of root.querySelectorAll(`button[data-filter="${b.dataset.filter}"]`)) {
      other.setAttribute('aria-pressed', String(other === b));
    }
    for (const el of document.querySelectorAll<HTMLElement>('.pd-change')) {
      const scopeOk = state.scope === 'all' || (el.dataset.scopes ?? '').split(' ').includes(state.scope!);
      const kindOk = state.kind === 'all' || el.dataset.kind === state.kind;
      el.hidden = !(scopeOk && kindOk);
    }
    for (const group of document.querySelectorAll('.pd-release')) {
      const empty = group.querySelector<HTMLElement>('.pd-release-empty');
      if (empty) empty.hidden = Boolean(group.querySelector('.pd-change:not([hidden])'));
    }
  });
}

/** The ⌘K hint says Ctrl K where that's the key. */
function shortcutHint() {
  if (/Mac|iPhone|iPad/.test(navigator.platform)) return;
  for (const k of document.querySelectorAll('[data-shortcut]')) k.textContent = 'Ctrl K';
}

phoneMenu();
outline();
copyButtons();
tabs();
changelogFilter();
shortcutHint();

/**
 * The review every change passes through before it's made: what it does, where
 * it lands, and the button that does it. A change to production, or to what
 * other people can open, has a band across its top saying so, and then takes a
 * deliberate press: focus starts on Cancel, and no key confirms it. What can't
 * be brought back also asks for its name typed. A preview's change starts on
 * the button, and ⌘↵ confirms it.
 *
 *   ReviewDialog(h, {
 *     key: 'redrive', open: model.redriving,
 *     title: 'Redrive 3 dead letters',
 *     where: { app, stage, target: ['on ', h.span.class('mono').children('export-index')] },
 *     body: [Diff(h, …)],
 *     confirmLabel: 'Redrive', // "Redrive on prod" there
 *     running, error,
 *     onConfirm: Message.ConfirmedRedrive(), onClose: Message.ClosedRedrive(),
 *   })
 *
 * It stays open while the action runs and if it fails, saying why. Its confirm
 * button carries `data-agent-confirm`: an agent can open it, but agreeing
 * takes a person. The owner keeps whether it's open in its Model.
 */
import { PROD_STAGE } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { AppName as AppNameSchema } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { AlertDialog } from 'effect/ui/kit';
import { GetAppSummary } from '../queries/apps.ts';
import { Icon } from './Icon.ts';
import { Flash, IconButton, StagePill } from './parts.ts';
import { withMod } from './shortcut.ts';

/** The dialog's `initialFocus`: a body with a field puts it on its first one. */
export type FirstField = View.Part<string, []>;

/** Where a change lands, for the line under the title and the band over it. */
export type ReviewWhere =
  /** One stage. Production has the band. */
  | { readonly app: AppName; readonly stage: StageName }
  /**
   * The app, whatever the stage. `prod` says what becomes of production, where it has the band;
   * `undeployed`: it has no stage to reach.
   */
  | {
      readonly app: AppName;
      readonly prod?: string | undefined;
      readonly undeployed?: boolean | undefined;
    }
  /** An org. */
  | { readonly org: string };

/** Production's band: the host it serves, which the change is about to reach. */
const ProductionBand = Html.component({
  name: 'ProductionBand',
  props: Schema.Struct({ app: AppNameSchema, note: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { summary } = h.queries;
    const host = AsyncResult.isSuccess(summary) ? hostOf(summary.value) : undefined;
    const says = h.props.note ?? `${host === undefined ? '' : `serves ${host} · `}live traffic`;
    return h.div
      .class('review-band')
      .children(Icon(h, 'globe', 's'), h.span.children(h.b.children('Production'), ` · ${says}`));
  },
});

/** The host production answers on: its own domain, else the platform's. */
const hostOf = (summary: {
  readonly hosts?: ReadonlyArray<string> | undefined;
  readonly stages: ReadonlyArray<{ readonly stage: string; readonly url: string }>;
}) => {
  const url = summary.stages.find((s) => s.stage === PROD_STAGE)?.url;
  return summary.hosts?.[0] ?? (url === undefined ? undefined : url.replace(/^https?:\/\//, ''));
};

const isGuarded = (where: ReviewWhere | undefined, access: string | undefined): boolean =>
  access !== undefined ||
  (where !== undefined &&
    'app' in where &&
    ('stage' in where ? where.stage === PROD_STAGE : 'prod' in where && where.prod !== undefined));

/** A touch screen opens its keyboard on a focused field: there, the name to type waits for a tap. */
const onTouch = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false;

export const ReviewDialog = <M, B extends View.Children<M> = [], T extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    /**
     * What it does, as a heading: "Redrive 3 dead letters". When that fails it's said again: "Couldn’t
     * redrive…".
     */
    readonly title: string;
    readonly where?: ReviewWhere | undefined;
    /** What it acts on, beside where: a few words. */
    readonly target?: T | undefined;
    /** It changes what other people can open: whose ("kestrel · 3 members"), for the band. */
    readonly access?: string | undefined;
    /** What happens, in a sentence. */
    readonly description?: string | undefined;
    /** What the confirm button says: what it does. On production it ends "on prod". */
    readonly confirmLabel: string;
    /** It destroys something. */
    readonly danger?: boolean | undefined;
    /** The action is running: the dialog waits for it. */
    readonly running: boolean;
    /** Why the last try failed: the reason alone. */
    readonly error?: string | null | undefined;
    /**
     * A name to type before it goes ahead ("Type design-lab to confirm"), for what can't be
     * brought back. The confirm stays off until it matches.
     */
    readonly typed?:
      | {
          readonly name: string;
          readonly value: string;
          readonly onInput: (value: string) => M;
        }
      | undefined;
    /** Why it can't go ahead yet: a form in the body that isn't filled in. */
    readonly notReady?: string | undefined;
    /**
     * What changes (a `Diff`), a form. A function of `FirstField` draws a field, and puts the part
     * on it.
     */
    readonly body?: B | ((first: FirstField) => B) | undefined;
    /** 720px rather than 600, for a body with two sides to it. */
    readonly wide?: boolean | undefined;
    /**
     * The id of what to focus once it closes, when what opened it is gone: a
     * menu's trigger, since the entry picked went with the menu.
     */
    readonly returnTo?: string | undefined;
    readonly onConfirm: M;
    readonly onClose: M;
  },
) =>
  AlertDialog(h, {
    key: options.key,
    props: {
      open: options.open,
      ...(options.returnTo === undefined ? {} : { triggerId: options.returnTo }),
    },
    onEmit: {
      RequestedOpen: () => undefined,
      // Escape and Cancel close it, unless the action is running.
      RequestedClose: () => (options.running ? undefined : options.onClose),
      Settled: () => undefined,
    },
    view: (dialog) => {
      const { typed, body, error, where, access, target, notReady } = options;
      const guarded = isGuarded(where, access);
      const unmatched = typed !== undefined && typed.value.trim() !== typed.name;
      const ready = !options.running && !unmatched && notReady === undefined;
      const failed = error !== undefined && error !== null;
      const errorId = h.id('review-error', options.key);
      const label =
        where !== undefined &&
        'stage' in where &&
        where.stage === PROD_STAGE &&
        !/\bprod\b/.test(options.confirmLabel)
          ? `${options.confirmLabel} on prod`
          : options.confirmLabel;
      const first =
        typed !== undefined && !onTouch()
          ? 'answer'
          : typeof body === 'function'
            ? 'field'
            : guarded || typed !== undefined
              ? 'cancel'
              : 'confirm';
      const cancel = dialog.close(
        h.button.class('btn').attrs({
          type: 'button',
          'data-size': 's',
          'aria-disabled': options.running ? 'true' : undefined,
        }),
      );
      const confirm = h.button
        .class('btn')
        .attrs({
          type: guarded ? 'button' : 'submit',
          'data-variant': options.danger ? 'danger-solid' : 'primary',
          'data-size': 's',
          'data-agent-confirm': label,
          'aria-disabled': ready ? undefined : 'true',
          'aria-busy': options.running ? 'true' : undefined,
          'aria-description': options.running
            ? undefined
            : unmatched
              ? `Type ${typed.name} to confirm`
              : notReady,
          title: options.running ? undefined : unmatched ? `Type ${typed.name} to confirm` : notReady,
        })
        .on('click', () => (guarded && ready ? options.onConfirm : undefined));
      const answer = h.input
        .class('ctl mono')
        .attrs({
          'data-size': 's',
          autocomplete: 'off',
          spellcheck: 'false',
          placeholder: typed?.name,
          // A failure is read out where the answer is typed, as well as announced.
          'aria-describedby': failed ? errorId : undefined,
        })
        .value(typed?.value ?? '')
        .on('input', ({ value }) => typed?.onInput(value))
        .on('keydown', ({ key, repeat }) =>
          key === 'Enter' && !repeat && guarded && ready ? options.onConfirm : undefined,
        );
      return h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dlg-backdrop')),
          dialog.viewport(h.div.class('dlg-viewport')).children(
            dialog.popup(h.div.class('dlg').attr('data-size', options.wide ? 'l' : 'm')).children(
              h.form
                .attr('novalidate', '')
                .on('submit', () => (ready && !guarded ? options.onConfirm : undefined))
                .on('keydown', ({ key, meta, ctrl, repeat }) =>
                  key === 'Enter' && (meta || ctrl) && !repeat && ready && !guarded && typed === undefined
                    ? options.onConfirm
                    : undefined,
                )
                .children(
                  access !== undefined
                    ? h.div
                        .class('review-band')
                        .children(
                          Icon(h, 'users', 's'),
                          h.span.children(h.b.children('Access'), ` · ${access}`),
                        )
                    : guarded && where !== undefined && 'app' in where
                      ? ProductionBand(h, {
                          key: 'band',
                          props: {
                            app: where.app,
                            ...('prod' in where && where.prod !== undefined ? { note: where.prod } : {}),
                          },
                        })
                      : null,
                  h.div
                    .class('dlg-header')
                    .children(
                      h.div
                        .class('min-w-0 flex-1')
                        .children(
                          dialog.title(h.h2.class('dlg-title')).children(options.title),
                          where === undefined
                            ? null
                            : h.div
                                .class('review-where')
                                .children(
                                  wherePill(h, where),
                                  target === undefined ? null : h.span.class('min-w-0').children(target),
                                ),
                        ),
                      dialog.close(
                        IconButton(h, { icon: 'x', label: 'Close', size: 's' }).attr('title', 'Close (Esc)'),
                      ),
                    ),
                  h.div.class('dlg-body').children(
                    options.description === undefined
                      ? null
                      : dialog.description(h.p.class('text-pretty')).children(options.description),
                    body === undefined
                      ? null
                      : h.div
                          .class('grid gap-3')
                          .children(typeof body === 'function' ? body(dialog.initialFocus) : body),
                    failed
                      ? Flash(h, {
                          tone: 'bad',
                          title: `Couldn’t ${options.title.charAt(0).toLowerCase()}${options.title.slice(1)}`,
                          alert: true,
                          children: [error],
                        }).id(errorId)
                      : null,
                  ),
                  h.div
                    .class('dlg-footer review-foot')
                    .children(
                      typed === undefined
                        ? null
                        : h.label
                            .class('review-typed')
                            .children(
                              h.span.children(
                                'Type ',
                                h.span.class('mono').children(typed.name),
                                ' to confirm',
                              ),
                              first === 'answer' ? dialog.initialFocus(answer) : answer,
                            ),
                      h.span
                        .class('review-buttons')
                        .children(
                          (first === 'cancel' ? dialog.initialFocus(cancel) : cancel).children('Cancel'),
                          (first === 'confirm' ? dialog.initialFocus(confirm) : confirm).children(
                            options.running ? `${label}…` : label,
                            guarded || typed !== undefined || options.running
                              ? null
                              : h.span.class('kbd-in').attr('aria-hidden', 'true').children(withMod('↵')),
                          ),
                        ),
                    ),
                ),
            ),
          ),
        ) ?? null,
      );
    },
  });

const wherePill = <M>(h: Html.H<M>, where: ReviewWhere) =>
  'org' in where
    ? h.span.class('stage-pill').children(Icon(h, 'users', 's'), h.span.children(where.org))
    : 'stage' in where
      ? StagePill(h, where.stage)
      : h.span
          .class('stage-pill')
          .children(
            Icon(h, 'layers', 's'),
            h.span.children(`${where.app} · ${where.undeployed ? 'no stages' : 'all stages'}`),
          );

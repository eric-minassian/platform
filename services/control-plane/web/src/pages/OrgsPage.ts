/**
 * The orgs you belong to (an admin sees every org): your role in each, how many people are in it and
 * which apps it has. A new one is named in a row over the others and reviewed, since whoever is added
 * to it later manages every app in it.
 */
import '../styles/orgs.css';
import { type MeResponse, type OrgRecord, validateOrgName } from '@ericminassian/platform-core';
import { Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { managesOrg, orgBlurb, roleLabel } from '#domain/orgs';
import { CreateOrg, OrgCommandsLive } from '../features/orgs/commands.ts';
import { RememberShapes } from '../features/orgs/shape.ts';
import { hereOf, orgHref } from '../links.ts';
import { ListOrgs, OrgsLive } from '../queries/orgs.ts';
import { stageMemory } from '../queries/remembered.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { FilterField, NoMatches } from '../ui/Filters.ts';
import { heldHeights, HeldWidth, HoldsHeights } from '../ui/held.ts';
import { HelpTip } from '../ui/HelpTip.ts';
import { Icon } from '../ui/Icon.ts';
import { IndexTools } from '../ui/IndexTable.ts';
import { OrgMark } from '../ui/OrgMark.ts';
import { Page } from '../ui/Page.ts';
import { Button, EmptyLoading, EmptyState, Skeleton, SkeletonText } from '../ui/parts.ts';
import { ReviewDialog } from '../ui/Review.ts';
import { LinkRow, RowName } from '../ui/rows.ts';

const OrgsRoute = AppRoute.subset(['Orgs']);

const NameField = Html.ref('NewOrgName', 'input');
const NewOrgButton = Html.ref('NewOrg', 'button');
/** The row of the org just made, which takes focus from its review. */
const CreatedRow = Html.ref('CreatedOrg', 'a');

/** How many orgs the list had last time: its next load holds as many rows. */
const rowsMemory = stageMemory('orgs-rows', Schema.Finite);
const ORGS_KEY = 'orgs';
const RememberRows = Command.make('RememberOrgsRows', { args: { rows: Schema.Finite } }, ({ rows }) =>
  rowsMemory.write(ORGS_KEY, rows),
);

const NO_ORGS = 'Create one, or ask an org’s owner to add you.';

const OrgsMessage = UiSchema.TaggedEnum({
  /** The orgs answered: how many there are is remembered. */
  ReadOrgs: {},
  EditedFilter: { value: Schema.String },
  ClickedClear: {},
  /** "New org", its button's or the address's (⌘K). */
  OpenedNew: {},
  ClosedNew: {},
  EditedName: { value: Schema.String },
  SubmittedName: {},
  ClosedReview: {},
  Confirmed: {},
  Created: { name: Schema.String },
  FailedCreate: { reason: Schema.String, taken: Schema.Boolean },
});
type Msg = typeof OrgsMessage.Type;
type H = Html.H<Msg>;

export const OrgsPage = Html.component({
  name: 'OrgsPage',
  props: Schema.Struct({ route: OrgsRoute }),
  model: Schema.Struct({
    /** What the new org is called, while its row is open. */
    name: Schema.NullOr(Schema.String),
    /** Enter was pressed on a name an org can't have: from then on the row says what's wrong. */
    tried: Schema.Boolean,
    /** A name the API said another org has. */
    taken: Schema.NullOr(Schema.String),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    created: Schema.NullOr(Schema.String),
    /** The orgs the list had last time; null on a first visit. */
    remembered: Schema.NullOr(Schema.Finite),
  }),
  message: OrgsMessage,
  queries: {
    orgs: { query: ListOrgs, args: () => ({}), onChange: () => OrgsMessage.ReadOrgs() },
    me: { query: GetMe, args: () => ({}) },
  },
  restore: (model) => ({ ...model, asking: false, error: null, created: null }),
})
  .make({
    init: () => ({
      name: null,
      tried: false,
      taken: null,
      asking: false,
      error: null,
      created: null,
      remembered: rowsMemory.read(ORGS_KEY),
    }),
    // Asked for in the address, from this page or on the way to it.
    subscriptions: ({ props }) =>
      props.route.search.new === true
        ? [Subscription.make('new', true, () => Stream.succeed(OrgsMessage.OpenedNew()))]
        : [],
    update: {
      ReadOrgs: ($) => {
        const { orgs, me } = $.queries;
        if (!AsyncResult.isSuccess(orgs)) return $.model;
        const rows = orgs.value.length;
        return $.evolve({ remembered: rows }).run(
          RememberRows.make({ rows }).pipe(Command.asNoop),
          RememberShapes.make({
            shapes: orgs.value.map((org) => ({
              org: org.name,
              shape: {
                apps: org.apps.length,
                members: org.members.length,
                ...(AsyncResult.isSuccess(me) ? { manages: managesOrg(org, me.value) } : {}),
              },
            })),
          }).pipe(Command.asNoop),
        );
      },
      EditedFilter: ($, { value }) => $.run(patched($.props.route, { q: value === '' ? undefined : value })),
      ClickedClear: ($) => $.run(patched($.props.route, { q: undefined })),
      OpenedNew: ($) => {
        const { route } = $.props;
        return $.evolve({ name: $.model.name ?? '', created: null }).run(
          HtmlCommand.Focus.make({ ref: NameField }).pipe(Command.asNoop),
          ...(route.search.new === undefined ? [] : [patched(route, { new: undefined })]),
        );
      },
      ClosedNew: ($) =>
        $.evolve({ name: null, tried: false, taken: null }).run(
          HtmlCommand.Focus.make({ ref: NewOrgButton }).pipe(Command.asNoop),
        ),
      // Org names are lowercase: what's typed is kept as it will be.
      EditedName: ($, { value }) => $.evolve({ name: value.trim().toLowerCase() }),
      SubmittedName: ($) => {
        const { name, taken } = $.model;
        const { orgs } = $.queries;
        return name === null ||
          whyNot(name, AsyncResult.isSuccess(orgs) ? orgs.value : [], taken) !== undefined
          ? $.evolve({ tried: true })
          : $.evolve({ asking: true, error: null });
      },
      ClosedReview: ($) => $.evolve({ asking: false, error: null }),
      Confirmed: ($) => {
        const { name } = $.model;
        if (name === null) return $.model;
        return $.evolve({ error: null }).run(
          CreateOrg.make({ payload: { name } }).pipe(
            Command.match({
              onSuccess: (org) => OrgsMessage.Created({ name: org.name }),
              onFailure: (failure) =>
                OrgsMessage.FailedCreate({
                  reason: failure.code === 'exists' ? `${name} is taken.` : failureMessage(failure),
                  taken: failure.code === 'exists',
                }),
            }),
            // Its row is there to take focus.
            Command.afterRefetch('5 seconds'),
          ),
        );
      },
      Created: ($, { name }) =>
        $.evolve({ asking: false, name: null, tried: false, created: name })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `created:${name}`, title: `Created ${name}`, type: 'success' },
          })
          .run(HtmlCommand.Focus.make({ ref: CreatedRow }).pipe(Command.asNoop)),
      FailedCreate: ($, { reason, taken }) =>
        $.evolve({ error: reason, taken: taken ? $.model.name : $.model.taken }),
    },
    head: () => [Head.title('Orgs')],
    view: (h, model) => {
      const { route } = h.props;
      const { q = '' } = route.search;
      const { orgs } = h.queries;
      const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
      const failure = failureOf(orgs);
      const every = AsyncResult.isSuccess(orgs)
        ? orgs.value.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        : [];
      const needle = q.trim().toLowerCase();
      const shown = every.filter(
        (org) =>
          needle === '' || [org.name, orgBlurb(org)].some((text) => text.toLowerCase().includes(needle)),
      );
      const none = AsyncResult.isSuccess(orgs) && every.length === 0;
      const form = model.name === null ? null : newRow(h, model.name, model.tried, every, model.taken);
      const newButton = (primary: boolean) =>
        Button(h, { size: 's', icon: 'plus', variant: primary ? 'primary' : 'normal' })
          .ref(NewOrgButton)
          .on('click', OrgsMessage.OpenedNew())
          .children('New org');
      return Page(h, {
        title: 'Orgs',
        children: [
          none
            ? null
            : IndexTools(h, {
                children: [
                  FilterField(h, {
                    label: 'Filter orgs',
                    value: q,
                    onInput: (value) => OrgsMessage.EditedFilter({ value }),
                  }),
                ],
                end: [newButton(true)],
              }).class('apps-tools'),
          failure !== undefined
            ? frame(h, [
                ErrorState(h, {
                  key: 'failed',
                  props: { title: 'Couldn’t load the orgs', failure, waiting: orgs.waiting, inline: true },
                }),
              ])
            : !AsyncResult.isSuccess(orgs)
              ? model.remembered === 0
                ? frame(h, [EmptyLoading(h, { body: NO_ORGS, action: true })])
                : table(h, form, loadingRows(h, model.remembered ?? 3), false).attr('aria-busy', 'true')
              : none && form === null
                ? frame(h, [
                    EmptyState(h, {
                      icon: 'users',
                      title: 'You’re in no org yet',
                      children: [NO_ORGS],
                      action: [newButton(false)],
                    }),
                  ])
                : shown.length === 0 && form === null
                  ? frame(h, [
                      NoMatches(h, {
                        title: `No orgs match “${q.trim()}”`,
                        onClear: OrgsMessage.ClickedClear(),
                      }),
                    ])
                  : table(
                      h,
                      form,
                      shown.map((org) => orgRow(h, org, me, orgHref(hereOf(route), org.name), model.created)),
                      q.trim() === '',
                    ),
          ReviewDialog(h, {
            key: 'create',
            open: model.asking,
            title: `Create ${model.name ?? model.created ?? ''}`,
            where: { org: model.name ?? model.created ?? '' },
            target: ['new org · no apps'],
            description: `You become its only owner. Anyone you add later can deploy and manage every app in ${model.name ?? model.created ?? 'it'}.`,
            confirmLabel: 'Create org',
            running: h.isRunning(CreateOrg),
            error: model.error,
            onConfirm: OrgsMessage.Confirmed(),
            onClose: OrgsMessage.ClosedReview(),
          }),
        ],
      });
    },
  })
  .pipe(Component.provide([OrgCommandsLive, OrgsLive]));

const patched = (route: typeof OrgsRoute.Type, search: Partial<(typeof OrgsRoute.Type)['search']>) =>
  Router.patchSearch(OrgsRoute, route, search, { history: 'replace' }).pipe(Command.asNoop);

/** Why no org can be made under a name; undefined when one can. */
const whyNot = (name: string, orgs: ReadonlyArray<OrgRecord>, taken: string | null): string | undefined =>
  name === ''
    ? 'Name the org first'
    : name === taken || orgs.some((org) => org.name === name)
      ? `${name} is taken`
      : validateOrgName(name) === null
        ? undefined
        : 'Lowercase letters, digits and hyphens, starting and ending with a letter or digit, up to 39';

const frame = <C extends View.Children<Msg>>(h: H, children: C) =>
  h.div.class('table-frame orgs').children(children);

/** `whole` when its rows are every org: what the next load's rows are as tall as. */
const table = <F extends View.Input<Msg>, R extends View.Children<Msg>>(
  h: H,
  form: F,
  rows: R,
  whole: boolean,
) =>
  frame(h, [
    h.table.class('tbl orgs-table').children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Org'),
          h.th.attrs({ scope: 'col', 'data-fold': '' }).children(h.span.children('Your role')),
          h.th
            .attrs({ scope: 'col', 'data-fold': '', 'data-numeric': '' })
            .children(h.span.children('Members')),
          h.th.attr('scope', 'col').children(
            h.span.class('orgs-help').children(
              'Apps',
              HelpTip(h, {
                key: 'apps',
                props: {
                  label: 'About an org’s apps',
                  text: 'An app belongs to one org. Every member of the org manages it.',
                },
              }),
            ),
          ),
          h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Open')),
        ),
      ),
      h.tbody
        .onMount(HoldsHeights({ key: ORGS_KEY, parts: 'tr:not(.orgs-new)', reading: !whole }))
        .children(form, rows),
    ),
  ]);

/** The new org's row: its name, checked as it's typed. */
const newRow = (h: H, name: string, tried: boolean, orgs: ReadonlyArray<OrgRecord>, taken: string | null) => {
  const why = whyNot(name, orgs, taken);
  // A name half typed ("field-") isn't wrong yet: it says so once it's submitted, or at once when more
  // typing can't fix it.
  const wrong =
    why !== undefined &&
    name !== '' &&
    (tried || why.endsWith('taken') || /[^a-z0-9-]|^-/.test(name) || name.length > 39);
  return h.tr
    .key(':new')
    .class('orgs-new')
    .children(
      h.td.attr('colspan', '5').children(
        h.form
          .class('row-form')
          .attr('novalidate', '')
          .on('submit', OrgsMessage.SubmittedName())
          .on('keydown', ({ key }) => (key === 'Escape' ? OrgsMessage.ClosedNew() : undefined))
          .children(
            h.input
              .ref(NameField)
              .class('ctl')
              .attrs({
                'data-size': 's',
                'aria-label': 'Org name',
                'aria-invalid': wrong ? 'true' : undefined,
                'aria-describedby': h.id('name-help'),
                autocomplete: 'off',
                spellcheck: 'false',
                placeholder: 'Org name, e.g. field-notes',
              })
              .value(name)
              .on('input', ({ value }) => OrgsMessage.EditedName({ value })),
            Button(h, { size: 's', variant: 'primary', type: 'submit', disabled: why !== undefined })
              .attr('title', why)
              .children('Create org'),
            Button(h, { size: 's', variant: 'link' }).on('click', OrgsMessage.ClosedNew()).children('Cancel'),
            h.p
              .id(h.id('name-help'))
              .class(wrong ? 'field-error' : 'field-hint')
              .children(wrong ? `${why}.` : 'Lowercase letters, digits and hyphens. You become its owner.'),
          ),
      ),
    );
};

/** The most marks drawn for an org's apps; the rest are a number. */
const MARKS = 6;

const orgRow = (h: H, org: OrgRecord, me: MeResponse | undefined, href: string, created: string | null) => {
  const role = roleLabel(org, me);
  const name = RowName(h, href).children(org.name);
  return LinkRow(h)
    .key(org.name)
    .children(
      h.td.children(
        h.div.class('orgs-org').children(
          OrgMark(h, org.name, 'm'),
          h.div.class('app-id').children(
            org.name === created ? name.ref(CreatedRow) : name,
            h.div
              .class('orgs-sub')
              .attr('title', org.description)
              .children(
                me !== undefined && role === undefined
                  ? null
                  : h.span.class('orgs-role').children(
                      HeldWidth(h, {
                        key: `org-role:${org.name}`,
                        reading: me === undefined,
                        children: role === undefined ? SkeletonText(h, 'Admin') : h.span.children(role),
                      }),
                      ' · ',
                    ),
                orgBlurb(org),
              ),
          ),
        ),
      ),
      h.td.attr('data-fold', '').children(role === undefined ? null : h.span.children(role)),
      h.td
        .attrs({ 'data-fold': '', 'data-numeric': '' })
        .children(h.span.children(String(org.members.length))),
      h.td.children(
        org.apps.length === 0
          ? h.span.class('t-secondary').children('None')
          : h.div
              .class('orgs-apps')
              .attr('title', org.apps.join(', '))
              .children(
                h.span.class('sr-only').children(org.apps.join(', ')),
                org.apps.slice(0, MARKS).map((app) => AppMark(h, app, 's')),
                org.apps.length > MARKS
                  ? h.span.attr('aria-hidden', 'true').children(`+${org.apps.length - MARKS}`)
                  : null,
              ),
      ),
      h.td.class('orgs-go').children(Icon(h, 'chevron-right', 's')),
    );
};

/** The list while the orgs are read: as many rows as it had last time, each as tall as it was. */
const loadingRows = (h: H, rows: number) => {
  const heights = heldHeights(ORGS_KEY);
  return Array.from({ length: rows }, (_, i) =>
    h.tr
      .key(String(i))
      .style({ height: heights?.[i] === undefined ? undefined : `${heights[i]}px` })
      .children(
        h.td.children(
          h.div
            .class('orgs-org')
            .children(
              Skeleton(h, 'size-6 rounded-md'),
              h.div
                .class('app-id')
                .children(
                  h.div.class('row-name').children(SkeletonText(h, 'kestrel')),
                  h.div.class('orgs-sub').children(SkeletonText(h, 'Notes, shared with the writing group')),
                ),
            ),
        ),
        h.td.attr('data-fold', '').children(SkeletonText(h, 'Owner')),
        h.td.attrs({ 'data-fold': '', 'data-numeric': '' }).children(SkeletonText(h, '3')),
        h.td.children(Skeleton(h, 'h-4.5 w-15')),
        h.td.class('orgs-go').children(h.span.children('')),
      ),
  );
};

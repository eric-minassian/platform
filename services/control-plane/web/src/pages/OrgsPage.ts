/**
 * The orgs you belong to (an admin sees every org): who's in each, your role
 * there and how many apps it has; and making a new one, which you own.
 */
import { type MeResponse, type OrgRecord, validateOrgName } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { orgBlurb, roleLabel } from '#domain/orgs';
import { CreateOrg } from '../features/orgs/commands.ts';
import { NoteShapes } from '../features/orgs/shape.ts';
import { hereOf, orgHref } from '../links.ts';
import { ListOrgs } from '../queries/orgs.ts';
import { stageMemory } from '../queries/remembered.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { FormDialog } from '../ui/FormDialog.ts';
import { MemberStack } from '../ui/members.ts';
import { Page } from '../ui/Page.ts';
import { Button, EmptyLoading, EmptyState, PageHeader, Panel, Skeleton, SkeletonText } from '../ui/parts.ts';
import { Row, RowLink } from '../ui/rows.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../ui/table.ts';

const OrgsRoute = AppRoute.subset(['Orgs']);

const NameField = Html.ref('NewOrgName', 'input');

/** The server cuts longer descriptions to this length. */
export const DESCRIPTION_MAX = 200;

/** How many orgs the list had last time (one entry, `ORGS_KEY`): its next load holds as many rows. */
const rowsMemory = stageMemory('orgs-rows', Schema.Finite);
const ORGS_KEY = 'orgs';

const NO_ORGS = "Create one, or ask an org's owner to add you.";

const RememberRows = Command.make('RememberOrgsRows', { args: { rows: Schema.Finite } }, ({ rows }) =>
  rowsMemory.write(ORGS_KEY, rows),
);

const OrgsMessage = UiSchema.TaggedEnum({
  /** The orgs answered: how many there are is remembered. */
  ChangedOrgs: {},
  ClickedSort: { key: Schema.String, numeric: Schema.Boolean },
  ClickedRow: { org: Schema.String },
  ClickedNew: {},
  ClosedNew: {},
  EditedName: { value: Schema.String },
  LeftName: {},
  EditedDescription: { value: Schema.String },
  SubmittedNew: {},
  /** Enter before the name is one an org can have: focus goes to it, saying what's wrong. */
  SubmittedIncomplete: {},
  CreatedOrg: { name: Schema.String },
  FailedCreate: { reason: Schema.String },
  /** The name is another org's. */
  FoundNameTaken: { name: Schema.String },
});
type Msg = typeof OrgsMessage.Type;

export const OrgsPage = Html.component({
  name: 'OrgsPage',
  props: Schema.Struct({ route: OrgsRoute }),
  model: Schema.Struct({
    sort: Schema.NullOr(Sort),
    creating: Schema.Boolean,
    name: Schema.String,
    /** The name field was left once: from then on what's wrong with it shows as it's typed. */
    nameLeft: Schema.Boolean,
    description: Schema.String,
    error: Schema.NullOr(Schema.String),
    /** A name the API said another org has: it's wrong on the field while it's typed. */
    taken: Schema.NullOr(Schema.String),
    /** The orgs the list had last time; null on a first visit. */
    remembered: Schema.NullOr(Schema.Finite),
  }),
  message: OrgsMessage,
  queries: {
    orgs: { query: ListOrgs, args: () => ({}), onChange: () => OrgsMessage.ChangedOrgs() },
    me: { query: GetMe, args: () => ({}) },
  },
  restore: (model) => ({ ...model, creating: false, error: null, taken: null }),
}).make({
  // `new` in the URL (⌘K's "New org") opens the dialog.
  init: ($) => ({
    sort: null,
    creating: $.props.route.search.new === true,
    name: '',
    nameLeft: false,
    description: '',
    error: null,
    taken: null,
    remembered: rowsMemory.read(ORGS_KEY),
  }),
  update: ($, message) => {
    const time = $.props.route.search;
    const open = (org: string) =>
      Router.push(
        AppRoute,
        AppRoute.Org({ params: { org }, search: { range: time.range, from: time.from, to: time.to } }),
      );
    switch (message._tag) {
      case 'ChangedOrgs': {
        const orgs = $.queries.orgs;
        if (!AsyncResult.isSuccess(orgs)) return $.model;
        // Each org's counts, for its page's first load: as many app and member rows as it will list.
        const noted = NoteShapes.make({
          shapes: orgs.value.map((o) => ({
            org: o.name,
            shape: { apps: o.apps.length, members: o.members.length },
          })),
        }).pipe(Command.asNoop);
        return orgs.value.length === $.model.remembered
          ? $.run(noted)
          : $.evolve({ remembered: orgs.value.length }).run(
              RememberRows.make({ rows: orgs.value.length }).pipe(Command.asNoop),
              noted,
            );
      }
      case 'ClickedSort':
        return $.evolve({ sort: (sort) => nextSort(sort, message.key, message.numeric) });
      case 'ClickedRow':
        return $.run(open(message.org).pipe(Command.asNoop));
      case 'ClickedNew':
        // Each opening starts a blank form.
        return $.evolve({
          creating: true,
          name: '',
          nameLeft: false,
          description: '',
          error: null,
          taken: null,
        });
      case 'ClosedNew':
        return $.evolve({ creating: false, error: null }).run(
          Router.patchSearch(OrgsRoute, $.props.route, { new: undefined }, { history: 'replace' }).pipe(
            Command.asNoop,
          ),
        );
      case 'EditedName':
        // Org names are lowercase: what's typed is kept as it will be.
        return $.evolve({ name: message.value.trim().toLowerCase(), error: null });
      case 'LeftName':
        return $.evolve({ nameLeft: true });
      case 'EditedDescription':
        return $.evolve({ description: message.value });
      case 'SubmittedIncomplete':
        return $.evolve({ nameLeft: $.model.name !== '' }).run(
          HtmlCommand.Focus.make({ ref: NameField }).pipe(Command.asNoop),
        );
      case 'SubmittedNew': {
        const description = $.model.description.trim();
        return $.evolve({ error: null }).run(
          CreateOrg.make({
            payload: { name: $.model.name, ...(description === '' ? {} : { description }) },
          }).pipe(
            Command.match({
              onSuccess: (org) => OrgsMessage.CreatedOrg({ name: org.name }),
              onFailure: (failure) =>
                failure.code === 'exists'
                  ? OrgsMessage.FoundNameTaken({ name: $.model.name })
                  : OrgsMessage.FailedCreate({ reason: failureMessage(failure) }),
            }),
          ),
        );
      }
      case 'CreatedOrg':
        return $.evolve({ creating: false })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `created:${message.name}`, title: `Created ${message.name}`, type: 'success' },
          })
          .run(open(message.name).pipe(Command.asNoop));
      case 'FailedCreate':
        return $.evolve({ error: message.reason });
      // Said on the name, like a name it can't be, with focus there and the name selected to retype.
      case 'FoundNameTaken':
        return $.evolve({ taken: message.name })
          .run(HtmlCommand.Focus.make({ ref: NameField }).pipe(Command.asNoop))
          .run(HtmlCommand.Select.make({ ref: NameField }).pipe(Command.asNoop));
      default:
        return absurd<never>(message);
    }
  },
  head: () => [Head.title('Orgs')],
  view: (h, model) => {
    const here = hereOf(h.props.route);
    const result = h.queries.orgs;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const problem = model.name === '' ? null : validateOrgName(model.name);
    const taken = model.taken !== null && model.taken === model.name;
    // A name half typed ("acme-") isn't wrong yet: it says so once the field is left, or at once
    // when more typing can't fix it (a character it can't hold, a leading hyphen, too long).
    const shown =
      problem !== null && (model.nameLeft || /[^a-z0-9-]|^-/.test(model.name) || model.name.length > 39);
    const nameId = h.id('name');
    const descriptionId = h.id('description');
    const hintId = h.id('name-hint');
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Orgs',
          description:
            "Every app belongs to an org, and every member of the org manages it. Owners also manage the org's members.",
          actions: [
            Button(h, { variant: 'primary', icon: 'add-plus' })
              .on('click', OrgsMessage.ClickedNew())
              .children('New org'),
          ],
        }),
        Panel(h, {
          label: 'Orgs',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          children: [
            AsyncResult.isInitial(result)
              ? model.remembered === 0
                ? EmptyLoading(h, { body: NO_ORGS, action: true })
                : orgsLoading(h, model.remembered ?? 3, model.sort)
              : !AsyncResult.isSuccess(result)
                ? ErrorState(h, {
                    key: 'error',
                    props: {
                      title: "Couldn't load the orgs",
                      waiting: result.waiting,
                      ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                    },
                  })
                : result.value.length === 0
                  ? EmptyState(h, {
                      icon: 'group',
                      title: "You're in no org yet",
                      children: [NO_ORGS],
                      action: [
                        Button(h, { icon: 'add-plus' })
                          .on('click', OrgsMessage.ClickedNew())
                          .children('New org'),
                      ],
                    })
                  : orgsTable(h, result.value, me, model.sort, here),
          ],
        }),
        FormDialog(h, {
          key: 'new-org',
          open: model.creating || h.props.route.search.new === true,
          title: 'New org',
          description: "You'll be its owner. Add members and move apps into it once it's made.",
          submitLabel: 'Create org',
          runningLabel: 'Creating…',
          running: h.isRunning(CreateOrg),
          ready: model.name !== '' && problem === null && !taken,
          error: model.error,
          onSubmit: OrgsMessage.SubmittedNew(),
          onIncomplete: OrgsMessage.SubmittedIncomplete(),
          onClose: OrgsMessage.ClosedNew(),
          body: [
            h.div.class('field').children(
              h.label.class('field-label').attr('for', nameId).children('Name'),
              h.input
                .id(nameId)
                .ref(NameField)
                .class('ctl mono')
                .attrs({
                  autocomplete: 'off',
                  spellcheck: 'false',
                  placeholder: 'e.g. acme',
                  'aria-invalid': shown || taken ? 'true' : undefined,
                  'aria-describedby': hintId,
                })
                .value(model.name)
                .on('input', ({ value }) => OrgsMessage.EditedName({ value }))
                .on('blur', OrgsMessage.LeftName()),
              h.p
                .id(hintId)
                .class(shown || taken ? 'field-error' : 'field-hint')
                .children(
                  taken
                    ? `There's already an org named ${model.name}.`
                    : !shown
                      ? "Lowercase letters, digits and hyphens. It can't be changed later."
                      : 'Lowercase letters, digits and hyphens, starting and ending with a letter or digit; up to 39.',
                ),
            ),
            h.div.class('field').children(
              h.label
                .class('field-label')
                .attr('for', descriptionId)
                .children('Description ', h.span.class('t-secondary font-normal').children('(optional)')),
              h.input
                .id(descriptionId)
                .class('ctl')
                .attrs({ maxlength: String(DESCRIPTION_MAX), placeholder: "Who it's for, in a line" })
                .value(model.description)
                .on('input', ({ value }) => OrgsMessage.EditedDescription({ value })),
            ),
          ],
        }),
      ],
    });
  },
});

const orgsTable = (
  h: Html.H<Msg>,
  orgs: ReadonlyArray<OrgRecord>,
  me: MeResponse | undefined,
  sort: Sort | null,
  here: ReturnType<typeof hereOf>,
) => {
  const rows = sortedBy(
    orgs.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
    sort,
    (o, key) =>
      key === 'role'
        ? (roleLabel(o, me) ?? '')
        : key === 'members'
          ? o.members.length
          : key === 'apps'
            ? o.apps.length
            : o.name,
  );
  return h.table.class('tbl orgs-table').children(
    orgsHead(h, sort),
    h.tbody.children(
      rows.map((o) => {
        const role = roleLabel(o, me) ?? '';
        return Row(h, { open: OrgsMessage.ClickedRow({ org: o.name }) })
          .key(o.name)
          .children(
            h.td
              .class('w-full max-w-0 min-w-40')
              .children(
                RowLink(h, orgHref(here, o.name)).class('font-medium').children(o.name),
                h.div
                  .class('t-small t-secondary truncate')
                  .attr('title', o.description)
                  .children(orgBlurb(o)),
              ),
            h.td
              .class(
                role === 'Admin' ? 't-secondary whitespace-nowrap' : 'whitespace-nowrap',
                'max-sm:hidden',
              )
              .children(role),
            // Under its header, which is a number's: the faces, then the count at the edge.
            h.td.attr('data-numeric', '').children(
              h.div.class('flex items-center justify-end gap-2.5').children(
                MemberStack(
                  h,
                  o.members.map((m) => m.github),
                  `members:${o.name}`,
                ),
                h.span.class('t-small t-secondary tabular').children(String(o.members.length)),
              ),
            ),
            h.td.attr('data-numeric', '').children(String(o.apps.length)),
          );
      }),
    ),
  );
};

const orgsHead = (h: Html.H<Msg>, sort: Sort | null) => {
  const header = (label: string, key: string, numeric = false) =>
    SortHeader(h, { label, key, sort, onSort: OrgsMessage.ClickedSort({ key, numeric }), numeric });
  return h.thead.children(
    h.tr.children(
      header('Org', 'name'),
      // A phone keeps who's in each org and drops your role in it: a header and its cells go together.
      header('Your role', 'role').class('max-sm:hidden'),
      header('Members', 'members', true),
      header('Apps', 'apps', true),
    ),
  );
};

/**
 * The list while the orgs are read: as many rows as it had last time (three on a first visit), each
 * cell's words and faces in its element, so a row is as tall as it will be.
 */
const orgsLoading = (h: Html.H<Msg>, rows: number, sort: Sort | null) =>
  h.table
    .class('tbl orgs-table')
    .attr('aria-busy', 'true')
    .children(
      orgsHead(h, sort),
      h.tbody.children(
        Array.from({ length: rows }, (_, i) =>
          h.tr
            .key(String(i))
            .children(
              h.td
                .class('w-full max-w-0 min-w-40')
                .children(
                  h.div.class('font-medium').children(SkeletonText(h, ['kestrel', 'demo'][i % 2]!)),
                  h.div
                    .class('t-small t-secondary truncate')
                    .children(SkeletonText(h, 'Notes, shared with the group')),
                ),
              h.td.class('whitespace-nowrap max-sm:hidden').children(SkeletonText(h, 'Owner')),
              h.td
                .attr('data-numeric', '')
                .children(
                  h.div
                    .class('flex items-center justify-end gap-2.5')
                    .children(
                      Skeleton(h, 'h-6 w-10 rounded-full'),
                      h.span.class('t-small tabular').children(SkeletonText(h, '3')),
                    ),
                ),
              h.td.attr('data-numeric', '').children(SkeletonText(h, '2')),
            ),
        ),
      ),
    );

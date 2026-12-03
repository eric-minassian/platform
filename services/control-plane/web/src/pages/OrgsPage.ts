/**
 * The orgs you belong to (an admin sees every org): who's in each, your role
 * there and how many apps it has; and making a new one, which you own.
 */
import { type MeResponse, type OrgRecord, validateOrgName } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { orgBlurb, roleLabel } from '#domain/orgs';
import { CreateOrg } from '../features/orgs/commands.ts';
import { hereOf, orgHref } from '../links.ts';
import { ListOrgs } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { FormDialog } from '../ui/FormDialog.ts';
import { MemberStack } from '../ui/members.ts';
import { Page } from '../ui/Page.ts';
import { Button, EmptyState, PageHeader, Panel, Skeleton } from '../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../ui/table.ts';

const OrgsRoute = AppRoute.subset(['Orgs']);

/** The server cuts longer descriptions to this length. */
export const DESCRIPTION_MAX = 200;

const OrgsMessage = UiSchema.TaggedEnum({
  ClickedSort: { key: Schema.String, numeric: Schema.Boolean },
  ClickedRow: { org: Schema.String },
  ClickedNew: {},
  ClosedNew: {},
  EditedName: { value: Schema.String },
  EditedDescription: { value: Schema.String },
  SubmittedNew: {},
  CreatedOrg: { name: Schema.String },
  FailedCreate: { reason: Schema.String },
});
type Msg = typeof OrgsMessage.Type;

export const OrgsPage = Html.component({
  name: 'OrgsPage',
  props: Schema.Struct({ route: OrgsRoute }),
  model: Schema.Struct({
    sort: Schema.NullOr(Sort),
    creating: Schema.Boolean,
    name: Schema.String,
    description: Schema.String,
    error: Schema.NullOr(Schema.String),
  }),
  message: OrgsMessage,
  queries: {
    orgs: { query: ListOrgs, args: () => ({}) },
    me: { query: GetMe, args: () => ({}) },
  },
  restore: (model) => ({ ...model, creating: false, error: null }),
}).make({
  init: () => ({ sort: null, creating: false, name: '', description: '', error: null }),
  update: ($, message) => {
    const time = $.props.route.search;
    const open = (org: string) =>
      Router.push(
        AppRoute,
        AppRoute.Org({ params: { org }, search: { range: time.range, from: time.from, to: time.to } }),
      );
    switch (message._tag) {
      case 'ClickedSort':
        return $.evolve({ sort: (sort) => nextSort(sort, message.key, message.numeric) });
      case 'ClickedRow':
        return $.run(open(message.org).pipe(Command.asNoop));
      case 'ClickedNew':
        // Each opening starts a blank form.
        return $.evolve({ creating: true, name: '', description: '', error: null });
      case 'ClosedNew':
        return $.evolve({ creating: false, error: null });
      case 'EditedName':
        // Org names are lowercase: what's typed is kept as it will be.
        return $.evolve({ name: message.value.trim().toLowerCase(), error: null });
      case 'EditedDescription':
        return $.evolve({ description: message.value });
      case 'SubmittedNew': {
        const description = $.model.description.trim();
        return $.evolve({ error: null }).run(
          CreateOrg.make({
            payload: { name: $.model.name, ...(description === '' ? {} : { description }) },
          }).pipe(
            Command.match({
              onSuccess: (org) => OrgsMessage.CreatedOrg({ name: org.name }),
              onFailure: (failure) => OrgsMessage.FailedCreate({ reason: failureMessage(failure) }),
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
              ? h.div
                  .class('grid gap-3 p-4')
                  .attr('aria-busy', 'true')
                  .children(Array.from({ length: 3 }, (_, i) => Skeleton(h, 'h-10 w-full').key(String(i))))
              : !AsyncResult.isSuccess(result)
                ? h.p
                    .class('t-secondary p-4')
                    .attr('role', 'alert')
                    .children(
                      failureOf(result) === undefined
                        ? "The orgs couldn't be read."
                        : failureMessage(failureOf(result)!),
                    )
                : result.value.length === 0
                  ? EmptyState(h, {
                      title: "You're in no org yet",
                      children: ["Create one, or ask an org's owner to add you."],
                    })
                  : orgsTable(h, result.value, me, model.sort, here),
          ],
        }),
        FormDialog(h, {
          key: 'new-org',
          open: model.creating,
          title: 'New org',
          description: "You'll be its owner. Add members and move apps into it once it's made.",
          submitLabel: 'Create org',
          runningLabel: 'Creating…',
          running: h.isRunning(CreateOrg),
          ready: model.name !== '' && problem === null,
          error: model.error,
          onSubmit: OrgsMessage.SubmittedNew(),
          onClose: OrgsMessage.ClosedNew(),
          body: [
            h.div.class('field').children(
              h.label.class('field-label').attr('for', nameId).children('Name'),
              h.input
                .id(nameId)
                .class('ctl mono')
                .attrs({
                  autocomplete: 'off',
                  spellcheck: 'false',
                  placeholder: 'e.g. acme',
                  'aria-invalid': problem === null ? undefined : 'true',
                  'aria-describedby': hintId,
                })
                .value(model.name)
                .on('input', ({ value }) => OrgsMessage.EditedName({ value })),
              h.p
                .id(hintId)
                .class(problem === null ? 'field-hint' : 'field-error')
                .children(
                  problem === null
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
  const header = (label: string, key: string, numeric = false) =>
    SortHeader(h, { label, key, sort, onSort: OrgsMessage.ClickedSort({ key, numeric }), numeric });
  return h.table.class('tbl orgs-table').children(
    h.thead.children(
      h.tr.children(
        header('Org', 'name'),
        header('Your role', 'role'),
        header('Members', 'members', true),
        header('Apps', 'apps', true),
      ),
    ),
    h.tbody.children(
      rows.map((o) => {
        const role = roleLabel(o, me) ?? '';
        return h.tr
          .key(o.name)
          .attr('data-clickable', '')
          .on('click', OrgsMessage.ClickedRow({ org: o.name }))
          .children(
            h.td.class('w-full max-w-0 min-w-40').children(
              h.a
                .class('link font-medium')
                .attrs({ href: orgHref(here, o.name), 'data-plain': '' })
                .children(o.name),
              h.div.class('t-small t-secondary truncate').attr('title', o.description).children(orgBlurb(o)),
            ),
            h.td
              .class(role === 'Admin' ? 't-secondary whitespace-nowrap' : 'whitespace-nowrap')
              .children(role),
            h.td.class('max-sm:hidden').children(
              h.div.class('flex items-center gap-2.5').children(
                MemberStack(
                  h,
                  o.members.map((m) => m.github),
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

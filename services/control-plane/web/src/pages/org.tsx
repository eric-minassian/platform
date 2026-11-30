/**
 * One org: its apps and its members. Its owners (and admins) also manage it
 * here: add and remove members and change their roles, describe it, link the
 * GitHub account CI may deploy its apps from, and delete it once it has no
 * apps. Its other members see it as it is, and can leave.
 */
import { useAtom, useAtomValue } from '@effect/atom-react';
import {
  GITHUB_LOGIN_PATTERN,
  type MeResponse,
  type OrgMember,
  type OrgRecord,
  type OrgRole,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { ChevronRight, MoreHorizontal, UserMinus, UserPlus, UserRoundCog } from 'lucide-react';
import { type ReactElement, type ReactNode, useCallback, useMemo, useState } from 'react';
import { ApiClient, isNotFound } from '../client.ts';
import { ConfirmAction } from '../components/actions/confirm-action.tsx';
import { report } from '../components/actions/report.ts';
import { columns, DataTable } from '../components/data-table.tsx';
import { MemberName } from '../components/members.tsx';
import {
  EmptyState,
  Fact,
  Facts,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  TableLoading,
} from '../components/page.tsx';
import { dangerPanel, SettingCard } from '../components/setting-card.tsx';
import { AppMark } from '../components/shell/sidebar.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { Button } from '../components/ui/button.tsx';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog.tsx';
import { Field, FieldDescription, FieldError, FieldLabel } from '../components/ui/field.tsx';
import { Input, InputGroup, InputGroupAddon, InputGroupInput } from '../components/ui/input.tsx';
import { Label } from '../components/ui/label.tsx';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu.tsx';
import { confirm } from '../components/ui/overlays.tsx';
import { Radio, RadioGroup } from '../components/ui/radio.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import {
  appsAtom,
  appsChanged,
  meAtom,
  orgAtom,
  orgChanged,
  orgMembersChanged,
  orgsChanged,
  platformMembersAtom,
} from '../data/atoms.ts';
import { fmtDateTime, relTime } from '../format.ts';
import { isOrgMember, managesOrg, orgBlurb, roleLabel, sameLogin } from '../lib/orgs.ts';
import { orgRoute } from '../router.tsx';
import { NotFound } from './not-found.tsx';

const updateOrgAtom = ApiClient.mutation('orgs', 'update');
const removeOrgAtom = ApiClient.mutation('orgs', 'remove');
const setMemberAtom = ApiClient.mutation('orgs', 'setMember');
const removeMemberAtom = ApiClient.mutation('orgs', 'removeMember');

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

const linkText = 'text-foreground underline-offset-4 hover:underline';

/** A list of names in words: "a", "a and b", "a, b and c". */
const listed = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

export function OrgPage(): ReactElement {
  const { org: name } = orgRoute.useParams();
  const result = useAtomValue(orgAtom(name));
  const me = Option.getOrUndefined(AsyncResult.value(useAtomValue(meAtom)));
  const org = Option.getOrUndefined(AsyncResult.value(result));
  if (result._tag === 'Failure' && !org) {
    if (isNotFound(result.cause)) {
      return (
        <NotFound
          title="Org not found"
          action={
            <Button variant="outline" render={<Link to="/orgs" />}>
              All orgs
            </Button>
          }
        >
          There's no org named {name}, or you're not one of its members.
        </NotFound>
      );
    }
    return (
      <>
        <PageHeader title={name} />
        <div className="rounded-xl border bg-card">
          <LoadError error={result.cause} />
        </div>
      </>
    );
  }
  const role = org && me ? roleLabel(org, me) : undefined;
  return (
    <>
      <PageHeader
        title={
          <>
            <span className="truncate">{name}</span>
            {role && <Badge className="animate-fade-in">{role}</Badge>}
          </>
        }
        // One line either way, so the page doesn't move when the org arrives.
        description={org ? orgBlurb(org) : <Skeleton className="my-0.5 h-4 w-64" />}
        actions={org && me && isOrgMember(org, me.github) ? <LeaveOrg org={org} me={me} /> : undefined}
      />
      {org && me ? (
        // Keyed by org: each form starts from the record once, not on every refetch.
        <OrgBody key={name} org={org} me={me} />
      ) : (
        <OrgLoading />
      )}
    </>
  );
}

/** The page's first cards in their frames, while the org loads: an app's row, members' rows. */
function OrgLoading() {
  const note = (
    <span className="flex h-4 items-center">
      <Skeleton className="h-2.5 w-40" />
    </span>
  );
  return (
    <div aria-busy className="flex max-w-3xl flex-col gap-5">
      <Panel flush title="Apps" description={note}>
        <div className="flex items-center gap-3 border-t px-5 py-3">
          <Skeleton className="size-7 rounded-md" />
          <span className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-2.5 w-48" />
          </span>
        </div>
      </Panel>
      <Panel flush title="Members" description={note}>
        <TableLoading rows={2} rowHeight={49} />
      </Panel>
    </div>
  );
}

function OrgBody({ org, me }: { org: OrgRecord; me: MeResponse }) {
  const manage = managesOrg(org, me);
  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <AppsPanel org={org} />
      <MembersPanel org={org} me={me} manage={manage} />
      {manage ? (
        <>
          <DescriptionForm org={org} />
          <GithubForm org={org} />
          <DeleteOrg org={org} />
        </>
      ) : (
        <Details org={org} />
      )}
    </div>
  );
}

/** The org's apps, each linking to it, with its description from the apps list once that's read. */
function AppsPanel({ org }: { org: OrgRecord }) {
  const result = useAtomValue(appsAtom);
  const apps = Option.getOrUndefined(AsyncResult.value(result));
  const failed = result._tag === 'Failure';
  const byName = useMemo(() => new Map(apps?.map((s) => [s.app.name, s.app])), [apps]);
  return (
    <Panel
      flush
      title="Apps"
      description={
        org.apps.length
          ? `Every member of ${org.name} manages ${org.apps.length === 1 ? 'it' : 'them'}`
          : undefined
      }
    >
      {org.apps.length === 0 ? (
        <EmptyState title={`No apps in ${org.name}`} className="py-10">
          Move an app here from its Settings, or create one with{' '}
          <Mono className="text-foreground">
            plat apps create &lt;name&gt; --repo &lt;owner/name&gt; --org {org.name}
          </Mono>
          .
        </EmptyState>
      ) : (
        <ul className="flex flex-col border-t">
          {org.apps.map((name) => {
            const record = byName.get(name);
            return (
              <li key={name} className="border-b last:border-0">
                <Link
                  to="/apps/$app"
                  params={{ app: name }}
                  className="flex items-center gap-3 px-5 py-3 outline-hidden hover:bg-muted focus-visible:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-accent"
                >
                  <AppMark name={name} className="size-7 rounded-md text-[13px]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{name}</span>
                    {/* Two lines from the start: the description fills the second once the list is read. */}
                    <span className="flex h-4 items-center truncate text-xs text-muted-foreground">
                      {record ? (
                        (record.description ?? record.repo)
                      ) : failed ? (
                        '​'
                      ) : (
                        <Skeleton className="h-2.5 w-48" />
                      )}
                    </span>
                  </span>
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-subtle" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

const ROLE_LABEL: Record<OrgRole, string> = { owner: 'Owner', member: 'Member' };

/** Owners first, then by login. */
const byRole = (a: OrgMember, b: OrgMember) =>
  Number(b.role === 'owner') - Number(a.role === 'owner') || a.github.localeCompare(b.github);

function MembersPanel({ org, me, manage }: { org: OrgRecord; me: MeResponse; manage: boolean }) {
  const [setting, setMember] = useAtom(setMemberAtom, { mode: 'promiseExit' });
  const [removing, removeMember] = useAtom(removeMemberAtom, { mode: 'promiseExit' });
  const busy = setting.waiting || removing.waiting;
  const onRole = useCallback(
    async (github: string, role: OrgRole) => {
      // Giving up your own ownership ends managing the org (unless you're an admin): asked first.
      if (sameLogin(github, me.github) && role === 'member' && me.role !== 'admin') {
        const sure = await confirm({
          title: `Stop owning ${org.name}?`,
          description: `You'll still manage its apps, but no longer its members, settings or apps leaving it.`,
          confirmLabel: 'Make me a member',
        });
        if (!sure) return;
      }
      await report(
        setMember({
          params: { org: org.name, github },
          payload: { role },
          reactivityKeys: orgMembersChanged(org),
        }),
        `${github} is now ${role === 'owner' ? 'an owner' : 'a member'} of ${org.name}`,
      );
    },
    [org, me, setMember],
  );
  const onRemove = useCallback(
    async (github: string) => {
      const sure = await confirm({
        title: `Remove ${github} from ${org.name}?`,
        description: org.apps.length
          ? `They'll no longer manage ${listed(org.apps)}, unless they're a platform admin.`
          : `They'll no longer see ${org.name}.`,
        confirmLabel: 'Remove member',
        destructive: true,
      });
      if (!sure) return;
      await report(
        removeMember({ params: { org: org.name, github }, reactivityKeys: orgMembersChanged(org) }),
        `Removed ${github} from ${org.name}`,
      );
    },
    [org, removeMember],
  );
  const tableColumns = useMemo(
    () => memberColumns(me, manage, busy, onRole, onRemove),
    [me, manage, busy, onRole, onRemove],
  );
  const members = useMemo(() => org.members.toSorted(byRole), [org.members]);
  return (
    <Panel
      flush
      title="Members"
      description={`${members.length} ${members.length === 1 ? 'member' : 'members'}`}
      actions={manage ? <AddMember org={org} me={me} /> : undefined}
      footer={manage ? undefined : <span>Owners add and remove members.</span>}
    >
      <DataTable columns={tableColumns} data={members} getRowId={(m) => m.github} />
    </Panel>
  );
}

const member = columns<OrgMember>();

function memberColumns(
  me: MeResponse,
  manage: boolean,
  busy: boolean,
  onRole: (github: string, role: OrgRole) => Promise<void>,
  onRemove: (github: string) => Promise<void>,
) {
  return member.columns([
    member.accessor('github', {
      header: 'Member',
      sortFn: 'alphanumeric',
      meta: { className: 'w-full' },
      cell: ({ getValue }) => (
        <span className="flex items-center gap-2">
          <MemberName github={getValue()} className="font-medium" />
          {getValue() === me.github && <span className="text-xs text-muted-foreground">you</span>}
        </span>
      ),
    }),
    member.accessor('role', {
      header: 'Role',
      cell: ({ getValue }) => ROLE_LABEL[getValue()],
    }),
    member.accessor('addedAt', {
      header: 'Added',
      meta: { className: 'whitespace-nowrap max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ row }) => (
        <span
          className="text-muted-foreground"
          title={`${fmtDateTime(row.original.addedAt)}${row.original.addedBy === 'platform' ? '' : `, by ${row.original.addedBy}`}`}
        >
          {relTime(row.original.addedAt)}
        </span>
      ),
    }),
    ...(manage
      ? [
          member.display({
            id: 'actions',
            header: () => <span className="sr-only">Actions</span>,
            meta: { className: 'w-0 whitespace-nowrap text-right' },
            cell: ({ row }) => {
              const m = row.original;
              const self = sameLogin(m.github, me.github);
              const next: OrgRole = m.role === 'owner' ? 'member' : 'owner';
              return (
                <Menu
                  onAction={(action) => {
                    if (action === 'role') void onRole(m.github, next);
                    else if (action === 'remove') void onRemove(m.github);
                  }}
                >
                  <MenuTrigger
                    disabled={busy}
                    render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${m.github}`} />}
                  >
                    <MoreHorizontal />
                  </MenuTrigger>
                  <MenuContent align="end" className="w-48">
                    <MenuItem value="role">
                      <UserRoundCog />
                      {next === 'owner' ? 'Make owner' : 'Make member'}
                    </MenuItem>
                    {/* You leave with the page's Leave, which says what you lose. */}
                    {!self && (
                      <>
                        <MenuSeparator />
                        <MenuItem value="remove" destructive>
                          <UserMinus />
                          Remove from org
                        </MenuItem>
                      </>
                    )}
                  </MenuContent>
                </Menu>
              );
            },
          }),
        ]
      : []),
  ]);
}

/** "Add member": a platform member who isn't in the org yet, as a member or an owner. */
function AddMember({ org, me }: { org: OrgRecord; me: MeResponse }) {
  const [open, setOpen] = useState(false);
  // Each opening starts a blank form; the last one's stays on screen while the dialog fades out.
  const [round, setRound] = useState(0);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setRound((r) => r + 1);
          setOpen(true);
        }}
      >
        <UserPlus />
        Add member
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent width="28rem">
          <AddMemberForm key={round} org={org} me={me} onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function AddMemberForm({ org, me, onDone }: { org: OrgRecord; me: MeResponse; onDone: () => void }) {
  const result = useAtomValue(platformMembersAtom);
  const platform = Option.getOrUndefined(AsyncResult.value(result));
  const candidates = (platform ?? [])
    .filter((m) => !isOrgMember(org, m.github))
    .toSorted((a, b) => a.github.localeCompare(b.github));
  const [adding, setMember] = useAtom(setMemberAtom, { mode: 'promiseExit' });
  const [github, setGithub] = useState<string | null>(null);
  const [role, setRole] = useState<OrgRole>('member');
  // Only an admin puts an admin in an org: a member sees them, but can't pick them.
  const blocked = (m: { role: string }) => m.role === 'admin' && me.role !== 'admin';
  const someBlocked = candidates.some(blocked);
  const submit = async () => {
    if (!github) return;
    const done = await report(
      setMember({
        params: { org: org.name, github },
        payload: { role },
        reactivityKeys: orgMembersChanged(org),
      }),
      `Added ${github} to ${org.name}`,
    );
    if (done) onDone();
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (github && !adding.waiting) void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>Add a member to {org.name}</DialogTitle>
        <DialogDescription>Members manage all of its apps; owners also manage the org.</DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-5">
        {result._tag === 'Failure' && !platform ? (
          <LoadError error={result.cause} className="py-4" />
        ) : platform && candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Every platform member is in {org.name}. Others join the platform in{' '}
            <Mono className="text-foreground">platform.config.ts</Mono> first.
          </p>
        ) : (
          <>
            <Field>
              <FieldLabel>Member</FieldLabel>
              <Select
                value={github}
                onValueChange={(v) => setGithub(typeof v === 'string' ? v : null)}
                disabled={!platform}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={platform ? 'Choose a platform member' : 'Loading members…'} />
                </SelectTrigger>
                <SelectContent>
                  {candidates.map((m) => (
                    <SelectItem key={m.github} value={m.github} label={m.github} disabled={blocked(m)}>
                      <MemberName github={m.github} />
                      {m.role === 'admin' && <span className="ml-auto pl-3 text-xs text-subtle">admin</span>}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>
                {someBlocked
                  ? 'Platform members not in the org yet. Only an admin can add an admin.'
                  : 'Platform members not in the org yet.'}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>Role</FieldLabel>
              <RadioGroup
                value={role}
                onValueChange={(v) => setRole(v === 'owner' ? 'owner' : 'member')}
                className="flex-row flex-wrap gap-x-6 gap-y-2 py-1"
              >
                <Label className="text-sm font-normal">
                  <Radio value="member" />
                  Member
                </Label>
                <Label className="text-sm font-normal">
                  <Radio value="owner" />
                  Owner
                </Label>
              </RadioGroup>
            </Field>
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!github || adding.waiting}>
          {adding.waiting ? 'Adding…' : `Add to ${org.name}`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Leaving: the org keeps an owner (the API says so when you're its last), and you lose its apps. */
function LeaveOrg({ org, me }: { org: OrgRecord; me: MeResponse }) {
  const navigate = useNavigate();
  const [leaving, removeMember] = useAtom(removeMemberAtom, { mode: 'promiseExit' });
  const admin = me.role === 'admin';
  const lose = org.apps.length
    ? `You'll no longer manage ${listed(org.apps)}.`
    : `You'll no longer see ${org.name}.`;
  return (
    <ConfirmAction
      trigger={<Button variant="outline" size="sm" />}
      destructive
      disabled={leaving.waiting}
      title={`Leave ${org.name}?`}
      description={admin ? 'As a platform admin, you keep managing it and its apps.' : lose}
      confirmLabel={`Leave ${org.name}`}
      onConfirm={async () => {
        const done = await report(
          removeMember({
            params: { org: org.name, github: me.github },
            // Someone who can't see it afterwards leaves for the list: rereading it here would
            // only answer that it's gone.
            reactivityKeys: admin ? orgMembersChanged(org) : [...orgsChanged, ...appsChanged],
          }),
          `Left ${org.name}`,
        );
        if (done && !admin) await navigate({ to: '/orgs' });
        return done;
      }}
    >
      Leave org
    </ConfirmAction>
  );
}

// ---------------------------------------------------------------------------
// Settings, for owners
// ---------------------------------------------------------------------------

/** Saves one change to the org's record; resolves whether it saved. */
function useUpdate(org: string) {
  const [save, updateOrg] = useAtom(updateOrgAtom, { mode: 'promiseExit' });
  const update = (payload: { description?: string; github?: string | null }, what: string) =>
    report(
      updateOrg({ params: { org }, payload, reactivityKeys: [...orgChanged(org), ...orgsChanged] }),
      `Saved ${org}'s ${what}`,
    );
  return [save.waiting, update] as const;
}

function DescriptionForm({ org }: { org: OrgRecord }) {
  const [saving, update] = useUpdate(org.name);
  const [description, setDescription] = useState(org.description ?? '');
  return (
    <SettingCard
      title="Description"
      description="What the org is for, in a line. It shows under its name in the list of orgs."
      note={`Up to ${DESCRIPTION_MAX} characters.`}
      changed={description.trim() !== (org.description ?? '')}
      invalid={false}
      saving={saving}
      onSave={() => void update({ description: description.trim() }, 'description')}
      onDiscard={() => setDescription(org.description ?? '')}
    >
      <Input
        className="max-w-xl"
        value={description}
        maxLength={DESCRIPTION_MAX}
        placeholder="What the org is for, in a line"
        onValueChange={setDescription}
      />
    </SettingCard>
  );
}

function GithubForm({ org }: { org: OrgRecord }) {
  const [saving, update] = useUpdate(org.name);
  const [account, setAccount] = useState(org.github ?? '');
  const value = account.trim();
  const bad = value !== '' && !GITHUB_LOGIN_PATTERN.test(value);
  const note: ReactNode = org.github ? (
    <>
      Linked to{' '}
      <a className={linkText} href={`https://github.com/${org.github}`} target="_blank" rel="noreferrer">
        {org.github}
      </a>
      . Clear it to unlink.
    </>
  ) : (
    'A GitHub user or organization.'
  );
  return (
    <SettingCard
      title="GitHub account"
      description="CI deploys of the org's apps are also accepted from this account's repositories, beside platform members' own."
      note={note}
      changed={value !== (org.github ?? '')}
      invalid={bad}
      saving={saving}
      onSave={() =>
        void update({ github: value || null }, value ? 'GitHub account' : 'GitHub account (unlinked)')
      }
      onDiscard={() => setAccount(org.github ?? '')}
    >
      <InputGroup className="max-w-sm">
        <InputGroupAddon className="font-mono text-[13px]">github.com/</InputGroupAddon>
        <InputGroupInput
          className="font-mono text-[13px]"
          value={account}
          spellCheck={false}
          autoComplete="off"
          placeholder="acme"
          onValueChange={setAccount}
        />
      </InputGroup>
      {bad && (
        <FieldError match className="mt-2">
          Up to 39 letters, digits and single hyphens, not starting or ending with one.
        </FieldError>
      )}
    </SettingCard>
  );
}

function DeleteOrg({ org }: { org: OrgRecord }) {
  const navigate = useNavigate();
  const [del, removeOrg] = useAtom(removeOrgAtom, { mode: 'promiseExit' });
  const [typed, setTyped] = useState('');
  const name = org.name;
  return (
    <Panel
      className={dangerPanel}
      footer={
        <div className="ml-auto">
          <ConfirmAction
            trigger={<Button variant="destructive" size="sm" />}
            disabled={org.apps.length > 0 || del.waiting}
            title={`Delete ${name}?`}
            description="This removes the org and its list of members, and can't be undone."
            body={
              <Field>
                <FieldLabel>
                  Type <Mono>{name}</Mono> to confirm
                </FieldLabel>
                <Input
                  className="font-mono text-[13px]"
                  autoComplete="off"
                  spellCheck={false}
                  value={typed}
                  onValueChange={setTyped}
                />
              </Field>
            }
            canConfirm={typed === name}
            confirmLabel={`Delete ${name}`}
            onOpenChange={(open) => !open && setTyped('')}
            onConfirm={async () => {
              // The list only: rereading the org here would only answer that it's gone.
              const done = await report(
                removeOrg({ params: { org: name }, reactivityKeys: orgsChanged }),
                `Deleted ${name}`,
              );
              if (done) await navigate({ to: '/orgs' });
              return done;
            }}
          >
            Delete org
          </ConfirmAction>
        </div>
      }
    >
      <h2 className="text-base font-semibold tracking-tight">Delete org</h2>
      <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
        {org.apps.length ? (
          <>
            Move or delete its apps first:{' '}
            {org.apps.map((app, i) => (
              <span key={app}>
                {i > 0 && ', '}
                <Link to="/apps/$app/settings" params={{ app }} className={linkText}>
                  {app}
                </Link>
              </span>
            ))}
            .
          </>
        ) : (
          'Removes the org and its list of members.'
        )}
      </p>
    </Panel>
  );
}

/** The org's settings, for members who don't own it: as they are. */
function Details({ org }: { org: OrgRecord }) {
  return (
    <Panel title="Details" footer={<span>Owners change these.</span>}>
      <Facts>
        <Fact label="GitHub account">
          {org.github ? (
            <a
              className={linkText}
              href={`https://github.com/${org.github}`}
              target="_blank"
              rel="noreferrer"
            >
              {org.github}
            </a>
          ) : (
            <span className="text-muted-foreground">None linked</span>
          )}
        </Fact>
        <Fact label="Created">
          {fmtDateTime(org.createdAt)}
          {org.createdBy !== 'platform' && <span className="text-muted-foreground"> by {org.createdBy}</span>}
        </Fact>
      </Facts>
      <p className="mt-4 text-[13px] text-muted-foreground">
        CI deploys of the org's apps are accepted from platform members' repositories
        {org.github ? <> and from {org.github}'s</> : null}.
      </p>
    </Panel>
  );
}

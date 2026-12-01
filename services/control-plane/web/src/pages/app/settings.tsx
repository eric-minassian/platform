/**
 * An app's record: its description and the repository CI may deploy it
 * from, each saved on its own; the org whose members manage it, which its
 * owners can move it out of; who may open its stages; and whether the
 * public directory lists it, which plat.config.ts decides. Deleting the app
 * removes only that record, and only once no stage is left; it asks for the
 * app's name first.
 */
import { useAtom, useAtomValue } from '@effect/atom-react';
import {
  ACCESS_EMAIL_PATTERN,
  type AccessProtect,
  type AppSummary,
  OPEN_ACCESS,
  type OrgRecord,
  platformNames,
  REPO_PATTERN,
  type UpdateAppRequest,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { X } from 'lucide-react';
import { type ReactElement, type ReactNode, useId, useState } from 'react';
import { ApiClient } from '../../client.ts';
import { isProtected } from '../../components/access.tsx';
import { ConfirmAction } from '../../components/actions/confirm-action.tsx';
import { report } from '../../components/actions/report.ts';
import { MemberName, MemberStack } from '../../components/members.tsx';
import { Fact, Facts, Loading, Mono, PageHeader, Panel } from '../../components/page.tsx';
import { dangerPanel, SettingCard } from '../../components/setting-card.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Field, FieldDescription, FieldError, FieldLabel } from '../../components/ui/field.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Label } from '../../components/ui/label.tsx';
import { Radio, RadioGroup } from '../../components/ui/radio.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import {
  accessChanged,
  appChanged,
  appMoved,
  appsChanged,
  meAtom,
  orgsAtom,
  platformMembersAtom,
} from '../../data/atoms.ts';
import { useAppSummary } from '../../data/hooks.ts';
import { sameLogin } from '../../lib/orgs.ts';
import { appRoute } from '../../router.tsx';

const updateAppAtom = ApiClient.mutation('apps', 'update');
// The same endpoint, apart: a move in flight doesn't make the other cards read "Saving…".
const moveAppAtom = ApiClient.mutation('apps', 'update');
const removeAppAtom = ApiClient.mutation('apps', 'remove');
const setAccessAtom = ApiClient.mutation('apps', 'setAccess');

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

export function SettingsPage(): ReactElement {
  const { app } = appRoute.useParams();
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  return (
    <>
      <PageHeader
        title="Settings"
        description={`The record of ${app}: what it is, where it deploys from, which org manages it and who can open it.`}
      />
      {summary ? (
        // Keyed by app: each form starts from the record once, not on every refetch.
        <div key={app} className="flex max-w-3xl flex-col gap-5">
          <DescriptionForm summary={summary} />
          <RepositoryForm summary={summary} />
          <OrgCard summary={summary} />
          <AccessCard summary={summary} />
          <DirectoryPanel summary={summary} />
          <DangerZone summary={summary} />
        </div>
      ) : (
        <Loading className="max-w-3xl" />
      )}
    </>
  );
}

/** Saves one change to the app's record; resolves whether it saved. */
function useUpdate(app: string) {
  const [save, updateApp] = useAtom(updateAppAtom, { mode: 'promiseExit' });
  const update = (payload: UpdateAppRequest, what: string) =>
    report(
      updateApp({ params: { app }, payload, reactivityKeys: [...appChanged(app), ...appsChanged] }),
      `Saved ${app}'s ${what}`,
    );
  return [save.waiting, update] as const;
}

function DescriptionForm({ summary }: { summary: AppSummary }) {
  const record = summary.app;
  const [saving, update] = useUpdate(record.name);
  const [description, setDescription] = useState(record.description ?? '');
  return (
    <SettingCard
      title="Description"
      description="What the app does, in a line. It shows under the app's name in the list of apps."
      note={`Up to ${DESCRIPTION_MAX} characters.`}
      changed={description.trim() !== (record.description ?? '')}
      invalid={false}
      saving={saving}
      onSave={() => void update({ description: description.trim() }, 'description')}
      onDiscard={() => setDescription(record.description ?? '')}
    >
      <Input
        className="max-w-xl"
        value={description}
        maxLength={DESCRIPTION_MAX}
        placeholder="What the app does, in a line"
        onValueChange={setDescription}
      />
    </SettingCard>
  );
}

function RepositoryForm({ summary }: { summary: AppSummary }) {
  const record = summary.app;
  const [saving, update] = useUpdate(record.name);
  const [repo, setRepo] = useState(record.repo);
  const bad = !REPO_PATTERN.test(repo.trim());
  return (
    <SettingCard
      title="Repository"
      description="CI deploys are accepted only from this GitHub repository, through GitHub OIDC."
      note={
        <>
          <Mono className="text-xs text-foreground">main</Mono> deploys to prod; pull requests deploy
          previews.
        </>
      }
      changed={repo.trim() !== record.repo}
      invalid={bad}
      saving={saving}
      onSave={() => void update({ repo: repo.trim() }, 'repository')}
      onDiscard={() => setRepo(record.repo)}
    >
      <Input
        className="max-w-sm font-mono text-[13px]"
        value={repo}
        spellCheck={false}
        autoComplete="off"
        placeholder="owner/name"
        onValueChange={setRepo}
      />
      {bad && (
        <FieldError match className="mt-2">
          A GitHub repository as owner/name.
        </FieldError>
      )}
    </SettingCard>
  );
}

const linkText = 'text-foreground underline-offset-4 hover:underline';

/**
 * The org whose members manage the app, and moving it to another org you're
 * in. Only owners of its org (and admins) can move it: a move takes it away
 * from the org's members, so the dialog names who loses access and who gains it.
 */
function OrgCard({ summary }: { summary: AppSummary }) {
  const record = summary.app;
  const app = record.name;
  const me = Option.getOrUndefined(AsyncResult.value(useAtomValue(meAtom)));
  const orgs = Option.getOrUndefined(AsyncResult.value(useAtomValue(orgsAtom)));
  const [moving, moveApp] = useAtom(moveAppAtom, { mode: 'promiseExit' });
  const [target, setTarget] = useState<string | null>(null);
  const current = orgs?.find((o) => o.name === record.org);
  const choices = orgs?.filter((o) => o.name !== record.org) ?? [];
  const to = choices.find((o) => o.name === target);
  const isAdmin = me?.role === 'admin';
  const owner = current?.members.some((m) => sameLogin(m.github, me?.github) && m.role === 'owner') ?? false;
  const known = me !== undefined && orgs !== undefined;
  const canMove = isAdmin || owner;
  const note = !known ? (
    <Skeleton className="h-3 w-56" />
  ) : !canMove ? (
    `Only owners of ${record.org} can move it to another org.`
  ) : choices.length === 0 ? (
    <>
      You're in no other org.{' '}
      <Link to="/orgs" className={linkText}>
        Create one
      </Link>{' '}
      to move it there.
    </>
  ) : (
    'Its stages, data and deployments stay as they are.'
  );
  return (
    <Panel
      footer={
        <>
          <span className="flex min-w-0 flex-1 items-center">{note}</span>
          <ConfirmAction
            trigger={<Button size="sm" />}
            destructive={false}
            disabled={!known || !canMove || !to || moving.waiting}
            title={`Move ${app} to ${target ?? ''}?`}
            description={`Members of ${target ?? ''} will manage it instead of members of ${record.org}.`}
            body={to && current ? <MoveSummary app={summary} from={current} to={to} /> : undefined}
            confirmLabel={`Move to ${target ?? ''}`}
            onConfirm={async () => {
              if (!target) return false;
              const done = await report(
                moveApp({
                  params: { app },
                  payload: { org: target },
                  reactivityKeys: appMoved(app, record.org, target),
                }),
                `Moved ${app} to ${target}`,
              );
              if (done) setTarget(null);
              return done;
            }}
          >
            {moving.waiting ? 'Moving…' : 'Move app'}
          </ConfirmAction>
        </>
      }
    >
      <h2 className="text-base font-semibold tracking-tight">Org</h2>
      <p className="mt-1.5 mb-4 text-sm text-pretty text-muted-foreground">
        Every member of the app's org manages it: deploys, secrets, data and settings. Admins manage every
        app.
      </p>
      <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[13px] font-medium">Belongs to</span>
          <div className="flex h-8 items-center gap-3">
            <Link
              to="/orgs/$org"
              params={{ org: record.org }}
              className="rounded-sm text-sm font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              {record.org}
            </Link>
            <MemberStack members={record.owners} />
          </div>
        </div>
        <Field className="min-w-0">
          <FieldLabel>Move to</FieldLabel>
          <Select
            value={target}
            onValueChange={(v) => setTarget(typeof v === 'string' ? v : null)}
            disabled={!known || !canMove || choices.length === 0}
          >
            <SelectTrigger className="w-56">
              <SelectValue placeholder="Choose an org" />
            </SelectTrigger>
            <SelectContent>
              {choices.map((o) => (
                <SelectItem key={o.name} value={o.name} label={o.name}>
                  {o.name}
                  <span className="ml-auto pl-3 text-xs text-subtle tabular">
                    {o.members.length} {o.members.length === 1 ? 'member' : 'members'}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
    </Panel>
  );
}

/**
 * Who a move changes things for: the target org's members who gain the app,
 * and the current org's who lose it (platform admins keep every app). CI's
 * deploys stop being accepted when the repository's owner is only linked to
 * the org it leaves.
 */
function MoveSummary({ app, from, to }: { app: AppSummary; from: OrgRecord; to: OrgRecord }) {
  const platform = Option.getOrUndefined(AsyncResult.value(useAtomValue(platformMembersAtom)));
  const admins = new Set(platform?.filter((m) => m.role === 'admin').map((m) => m.github));
  const before = new Set(from.members.map((m) => m.github));
  const after = new Set(to.members.map((m) => m.github));
  const gain = [...after].filter((g) => !before.has(g));
  const lose = [...before].filter((g) => !after.has(g) && !admins.has(g));
  const keptByAdmins = [...before].filter((g) => !after.has(g) && admins.has(g));
  const owner = app.app.repo.split('/')[0]?.toLowerCase();
  const isMember = platform?.some((m) => m.github.toLowerCase() === owner) ?? true;
  const ciStops = !isMember && from.github?.toLowerCase() === owner && to.github?.toLowerCase() !== owner;
  const who = (list: readonly string[]) => (list.length ? list.join(', ') : 'Nobody');
  return (
    <div className="flex flex-col gap-3">
      <Facts className="grid-cols-[minmax(6rem,auto)_1fr]">
        <Fact label="Gain access">{who(gain)}</Fact>
        <Fact label="Lose access">{who(lose)}</Fact>
      </Facts>
      {keptByAdmins.length > 0 && (
        <p className="text-[13px] text-muted-foreground">
          {keptByAdmins.join(', ')} {keptByAdmins.length === 1 ? 'keeps' : 'keep'} access as a platform admin.
        </p>
      )}
      {ciStops && (
        <p className="text-[13px] text-warn">
          CI deploys from <Mono>{app.app.repo}</Mono> stop being accepted: <Mono>{owner}</Mono> is the GitHub
          account {from.name} links, and {to.name} {to.github ? `links ${to.github}` : 'links none'}.
        </p>
      )}
    </div>
  );
}

const PROTECT_CHOICES: ReadonlyArray<{ value: AccessProtect; label: string; detail: string }> = [
  { value: 'none', label: 'Public', detail: 'Anyone can open every stage.' },
  {
    value: 'previews',
    label: 'Previews protected',
    detail: 'Only the people let in can open previews. Prod stays public.',
  },
  {
    value: 'all',
    label: 'All stages protected',
    detail: 'Only the people let in can open any stage, prod included.',
  },
];

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Who may open the app's stages: which ones are protected, and who gets in
 * beside its org's members and platform admins: other platform members, who
 * sign in with GitHub, and anyone else by email address or domain. The
 * console's own app keeps the platform's sign-in, so it isn't set here.
 */
function AccessCard({ summary }: { summary: AppSummary }) {
  const record = summary.app;
  const app = record.name;
  const saved = record.access ?? OPEN_ACCESS;
  const fixed = app === platformNames.controlPlaneApp;
  const [saving, setAccess] = useAtom(setAccessAtom, { mode: 'promiseExit' });
  const [protect, setProtect] = useState<AccessProtect>(saved.protect);
  const [members, setMembers] = useState<readonly string[]>(saved.members);
  const [emails, setEmails] = useState<readonly string[]>(saved.emails);
  const [typed, setTyped] = useState('');
  // The address field says what's wrong once an entry was tried (added, saved or left), not while it's typed.
  const [tried, setTried] = useState(false);
  const id = useId();
  const open = protect === 'none';
  const entry = typed.trim().toLowerCase();
  const entryOk = ACCESS_EMAIL_PATTERN.test(entry);
  // An address typed but not added yet is saved with the rest, as it's plainly meant to be.
  const nextEmails = !open && entryOk && !emails.includes(entry) ? [...emails, entry] : emails;
  const changed =
    protect !== saved.protect || !sameList(members, saved.members) || !sameList(nextEmails, saved.emails);
  const showError = tried && entry !== '' && !entryOk;
  const addEmail = () => {
    if (!entry) return;
    if (!entryOk) {
      setTried(true);
      return;
    }
    if (!emails.includes(entry)) setEmails([...emails, entry]);
    setTyped('');
    setTried(false);
  };
  const save = async () => {
    if (!open && entry && !entryOk) {
      setTried(true);
      return;
    }
    const done = await report(
      setAccess({
        params: { app },
        payload: { protect, members: [...members], emails: [...nextEmails] },
        reactivityKeys: accessChanged(app),
      }),
      `Saved ${app}'s access`,
    );
    if (done) {
      setEmails(nextEmails);
      setTyped('');
      setTried(false);
    }
  };
  return (
    <SettingCard
      title="Access"
      description={`Which of the app's stages only some people can open. Members of ${record.org} and platform admins always get in.`}
      note={
        fixed
          ? "The console is the platform's own app: only platform members sign in to it."
          : 'Saving signs everyone out of protected stages until they sign in again.'
      }
      changed={changed}
      invalid={false}
      saving={saving.waiting}
      onSave={() => void save()}
      onDiscard={() => {
        setProtect(saved.protect);
        setMembers(saved.members);
        setEmails(saved.emails);
        setTyped('');
        setTried(false);
      }}
    >
      <div className="flex flex-col gap-6">
        <RadioGroup
          value={protect}
          onValueChange={(v) => setProtect(PROTECT_CHOICES.find((c) => c.value === v)?.value ?? 'none')}
          disabled={fixed}
          className="gap-3"
        >
          {PROTECT_CHOICES.map((c) => (
            <div key={c.value} className="flex flex-col gap-0.5">
              <Label className="text-sm font-normal">
                <Radio value={c.value} aria-describedby={`${id}-${c.value}`} />
                {c.label}
              </Label>
              <p id={`${id}-${c.value}`} className="pl-6 text-[13px] text-pretty text-muted-foreground">
                {c.detail}
              </p>
            </div>
          ))}
        </RadioGroup>
        {!open && (
          <>
            <AccessMembers record={summary.app} members={members} onChange={setMembers} disabled={fixed} />
            <Field invalid={showError} className="max-w-xl">
              <FieldLabel>Email addresses</FieldLabel>
              <FieldDescription>
                Anyone else, signing in with that address. <code>@example.com</code> lets in every address at
                a domain.
              </FieldDescription>
              {emails.length > 0 && (
                <AccessList label="Email addresses let in">
                  {emails.map((e) => (
                    <AccessRow
                      key={e}
                      name={e}
                      hint={e.startsWith('@') ? `every address at ${e.slice(1)}` : undefined}
                      disabled={fixed}
                      onRemove={() => setEmails(emails.filter((x) => x !== e))}
                    >
                      <span className="truncate font-mono text-[13px]">{e}</span>
                    </AccessRow>
                  ))}
                </AccessList>
              )}
              <div className="mt-1 flex items-center gap-2">
                <Input
                  className="max-w-sm font-mono text-[13px]"
                  value={typed}
                  disabled={fixed}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="name@example.com or @example.com"
                  onValueChange={setTyped}
                  onBlur={() => setTried(entry !== '')}
                  onKeyDown={(e) => {
                    // Enter adds the address, rather than saving the card.
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    addEmail();
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  aria-label="Add address"
                  disabled={fixed || !entry}
                  onClick={addEmail}
                >
                  Add
                </Button>
              </div>
              {showError && (
                <FieldError match>An address (name@example.com) or a domain (@example.com).</FieldError>
              )}
            </Field>
          </>
        )}
      </div>
    </SettingCard>
  );
}

/**
 * Platform members the app lets in beside its org's, and a pick of the
 * others: not its org's members or platform admins, who always get in.
 */
function AccessMembers({
  record,
  members,
  onChange,
  disabled,
}: {
  record: AppSummary['app'];
  members: readonly string[];
  onChange: (members: readonly string[]) => void;
  disabled: boolean;
}) {
  const platform = Option.getOrUndefined(AsyncResult.value(useAtomValue(platformMembersAtom)));
  const candidates = (platform ?? [])
    .filter(
      (m) =>
        m.role !== 'admin' &&
        !record.owners.some((o) => sameLogin(o, m.github)) &&
        !members.some((x) => sameLogin(x, m.github)),
    )
    .toSorted((a, b) => a.github.localeCompare(b.github));
  // Someone let in who has since joined the org, or left the platform (the API refuses a list with them).
  const hintOf = (github: string): ReactNode =>
    platform && !platform.some((m) => sameLogin(m.github, github)) ? (
      <span className="text-warn">not a platform member</span>
    ) : record.owners.some((o) => sameLogin(o, github)) ? (
      `in ${record.org}`
    ) : undefined;
  return (
    <Field className="max-w-xl">
      <FieldLabel>Platform members</FieldLabel>
      <FieldDescription>Beside {record.org}'s members, signing in with GitHub.</FieldDescription>
      {members.length > 0 && (
        <AccessList label="Platform members let in">
          {members.map((m) => (
            <AccessRow
              key={m}
              name={m}
              hint={hintOf(m)}
              disabled={disabled}
              onRemove={() => onChange(members.filter((x) => x !== m))}
            >
              <MemberName github={m} className="text-sm" />
            </AccessRow>
          ))}
        </AccessList>
      )}
      <Select
        value={null}
        onValueChange={(v, details) => {
          // Picking adds to the list above; the field itself stays empty, ready for the next.
          details.cancel();
          if (typeof v === 'string') onChange([...members, v]);
        }}
        disabled={disabled || !platform || candidates.length === 0}
      >
        <SelectTrigger className="mt-1 w-64">
          <SelectValue
            placeholder={
              !platform
                ? 'Loading members…'
                : candidates.length === 0
                  ? 'No other platform members'
                  : 'Add a platform member'
            }
          />
        </SelectTrigger>
        <SelectContent>
          {candidates.map((m) => (
            <SelectItem key={m.github} value={m.github} label={m.github}>
              <MemberName github={m.github} />
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function AccessList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul aria-label={label} className="mt-1 divide-y rounded-lg border">
      {children}
    </ul>
  );
}

function AccessRow({
  name,
  hint,
  disabled,
  onRemove,
  children,
}: {
  name: string;
  hint?: ReactNode;
  disabled: boolean;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <li className="flex h-10 items-center gap-3 pr-1.5 pl-3">
      <span className="flex min-w-0 flex-1 items-center">{children}</span>
      {hint && <span className="shrink-0 text-xs text-muted-foreground">{hint}</span>}
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Remove ${name}`}
        disabled={disabled}
        onClick={onRemove}
      >
        <X />
      </Button>
    </li>
  );
}

/**
 * Read here, not set: plat.config.ts's `listed` decides, so it changes with a
 * deploy. A protected prod is left out whatever it says.
 */
function DirectoryPanel({ summary }: { summary: AppSummary }) {
  const optOut = (
    <>
      <Mono className="text-foreground">listed: false</Mono> in{' '}
      <Mono className="text-foreground">plat.config.ts</Mono>
    </>
  );
  return (
    <Panel>
      <h2 className="text-base font-semibold tracking-tight">Public directory</h2>
      <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
        {isProtected(summary.app, 'prod') ? (
          <>Not listed: prod is protected, so the directory leaves it out.</>
        ) : summary.listed === undefined ? (
          <>Prod is listed once it's deployed, unless {optOut} keeps it out.</>
        ) : summary.listed ? (
          <>
            Listed: anyone can read prod's description, address and daily page views at{' '}
            <a
              className="font-mono text-[13px] text-foreground underline-offset-4 hover:underline"
              href="/v1/public/apps"
            >
              /v1/public/apps
            </a>
            . {optOut} takes it out.
          </>
        ) : (
          <>Not listed: {optOut} keeps it out.</>
        )}
      </p>
    </Panel>
  );
}

function DangerZone({ summary }: { summary: AppSummary }) {
  const app = summary.app.name;
  const navigate = useNavigate();
  const [del, removeApp] = useAtom(removeAppAtom, { mode: 'promiseExit' });
  const [typed, setTyped] = useState('');
  const live = summary.stages.filter((s) => s.status !== 'destroyed');
  return (
    <Panel
      className={dangerPanel}
      footer={
        <div className="ml-auto">
          <ConfirmAction
            trigger={<Button variant="destructive" size="sm" />}
            disabled={live.length > 0 || del.waiting}
            title={`Delete ${app}?`}
            description="This removes the app's record and can't be undone. Its repository and code are untouched."
            body={
              <Field>
                <FieldLabel>
                  Type <Mono>{app}</Mono> to confirm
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
            canConfirm={typed === app}
            confirmLabel="Delete app"
            onOpenChange={(open) => !open && setTyped('')}
            onConfirm={async () => {
              const done = await report(
                removeApp({ params: { app }, reactivityKeys: appsChanged }),
                `Deleted ${app}`,
              );
              if (done) await navigate({ to: '/' });
              return done;
            }}
          >
            Delete app
          </ConfirmAction>
        </div>
      }
    >
      <h2 className="text-base font-semibold tracking-tight">Delete app</h2>
      <p className="mt-1.5 text-sm text-pretty text-muted-foreground">
        {live.length ? (
          <>
            Destroy its stages first:{' '}
            {live.map((s, i) => (
              <span key={s.stage}>
                {i > 0 && ', '}
                <Mono className="text-foreground">{s.stage}</Mono>
              </span>
            ))}
            . Previews can be destroyed on{' '}
            <Link
              to="/apps/$app/deployments"
              params={{ app }}
              className="text-foreground underline-offset-4 hover:underline"
            >
              Deployments
            </Link>
            ; prod with{' '}
            <Mono className="whitespace-nowrap text-foreground">plat destroy --stage prod --force</Mono>.
          </>
        ) : (
          "Removes the app's record. Its repository and code are untouched."
        )}
      </p>
    </Panel>
  );
}

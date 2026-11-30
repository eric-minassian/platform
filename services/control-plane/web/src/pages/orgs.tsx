/**
 * The orgs you belong to (an admin sees every org): who's in each, your role
 * there and how many apps it has; and making a new one, which you own.
 */
import { useAtom, useAtomValue } from '@effect/atom-react';
import { type MeResponse, type OrgRecord, validateOrgName } from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Exit, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Plus } from 'lucide-react';
import { type ReactElement, useMemo, useState } from 'react';
import { ApiClient } from '../client.ts';
import { report } from '../components/actions/report.ts';
import { columns, DataTable } from '../components/data-table.tsx';
import { MemberStack } from '../components/members.tsx';
import { EmptyState, Loaded, PageHeader, Panel, TableLoading } from '../components/page.tsx';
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
import { Input } from '../components/ui/input.tsx';
import { meAtom, orgChanged, orgsAtom, orgsChanged } from '../data/atoms.ts';
import { orgBlurb, roleLabel } from '../lib/orgs.ts';

const createOrgAtom = ApiClient.mutation('orgs', 'create');

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

/** A table row's height: the org's name and its description under it. */
const ROW_HEIGHT = 62;

export function OrgsPage(): ReactElement {
  const result = useAtomValue(orgsAtom);
  const me = Option.getOrUndefined(AsyncResult.value(useAtomValue(meAtom)));
  return (
    <>
      <PageHeader
        title="Orgs"
        description="Every app belongs to an org, and every member of the org manages it. Owners also manage the org's members."
        actions={<NewOrg />}
      />
      <Panel flush>
        <Loaded result={result} loading={<TableLoading rows={3} rowHeight={ROW_HEIGHT} />}>
          {(orgs) => <OrgsTable orgs={orgs} me={me} />}
        </Loaded>
      </Panel>
    </>
  );
}

/** An org as the list shows it: with your role there, once the session is read. */
interface OrgRow extends OrgRecord {
  readonly role: string;
}

const col = columns<OrgRow>();

const orgColumns = col.columns([
  col.accessor('name', {
    header: 'Org',
    sortFn: 'alphanumeric',
    meta: { className: 'w-full max-w-0' },
    cell: ({ row }) => (
      <div className="min-w-40">
        <Link
          to="/orgs/$org"
          params={{ org: row.original.name }}
          className="rounded-sm font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
          onClick={(e) => e.stopPropagation()}
        >
          {row.original.name}
        </Link>
        <div className="truncate text-xs text-muted-foreground" title={row.original.description}>
          {orgBlurb(row.original)}
        </div>
      </div>
    ),
  }),
  col.accessor('role', {
    header: 'Your role',
    cell: ({ getValue }) => (
      <span className={getValue() === 'Admin' ? 'text-muted-foreground' : undefined}>{getValue()}</span>
    ),
  }),
  col.accessor((o) => o.members.length, {
    id: 'members',
    header: 'Members',
    meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ row }) => (
      <div className="flex items-center gap-2.5">
        <MemberStack members={row.original.members.map((m) => m.github)} />
        <span className="text-xs text-muted-foreground tabular">{row.original.members.length}</span>
      </div>
    ),
  }),
  col.accessor((o) => o.apps.length, {
    id: 'apps',
    header: 'Apps',
    meta: { numeric: true },
  }),
]);

function OrgsTable({ orgs, me }: { orgs: readonly OrgRecord[]; me: MeResponse | undefined }) {
  const navigate = useNavigate();
  // The role is part of the row, so the table redraws it when the session arrives.
  const rows = useMemo(() => orgs.map((o): OrgRow => ({ ...o, role: roleLabel(o, me) ?? '' })), [orgs, me]);
  return (
    <DataTable
      columns={orgColumns}
      data={rows}
      getRowId={(o) => o.name}
      initialSorting={[{ id: 'name', desc: false }]}
      onRowClick={(o) => void navigate({ to: '/orgs/$org', params: { org: o.name } })}
      empty={
        <EmptyState title="You're in no org yet">Create one, or ask an org's owner to add you.</EmptyState>
      }
    />
  );
}

/** "New org": a dialog for its name and description; the org opens once it's made. */
function NewOrg() {
  const [open, setOpen] = useState(false);
  // Each opening starts a blank form; the last one's stays on screen while the dialog fades out.
  const [round, setRound] = useState(0);
  return (
    <>
      <Button
        size="sm"
        onClick={() => {
          setRound((r) => r + 1);
          setOpen(true);
        }}
      >
        <Plus />
        New org
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent width="28rem">
          <NewOrgForm key={round} onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function NewOrgForm({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate();
  const [create, createOrg] = useAtom(createOrgAtom, { mode: 'promiseExit' });
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const problem = name === '' ? null : validateOrgName(name);
  const ready = name !== '' && problem === null;
  const submit = async () => {
    const exit = createOrg({
      payload: { name, ...(description.trim() ? { description: description.trim() } : {}) },
      reactivityKeys: [...orgsChanged, ...orgChanged(name)],
    });
    if (!(await report(exit, `Created ${name}`))) return;
    const result = await exit;
    onDone();
    if (Exit.isSuccess(result)) await navigate({ to: '/orgs/$org', params: { org: result.value.name } });
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !create.waiting) void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>New org</DialogTitle>
        <DialogDescription>
          You'll be its owner. Add members and move apps into it once it's made.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-5">
        <Field invalid={problem !== null}>
          <FieldLabel>Name</FieldLabel>
          <Input
            className="font-mono text-[13px] placeholder:font-sans placeholder:text-sm"
            placeholder="e.g. acme"
            autoComplete="off"
            spellCheck={false}
            value={name}
            onValueChange={(v) => setName(v.trim().toLowerCase())}
          />
          {problem ? (
            <FieldError match>
              Lowercase letters, digits and hyphens, starting and ending with a letter or digit; up to 39.
            </FieldError>
          ) : (
            <FieldDescription>
              Lowercase letters, digits and hyphens. It can't be changed later.
            </FieldDescription>
          )}
        </Field>
        <Field>
          <FieldLabel>
            Description <span className="font-normal text-muted-foreground">(optional)</span>
          </FieldLabel>
          <Input
            value={description}
            maxLength={DESCRIPTION_MAX}
            placeholder="Who it's for, in a line"
            onValueChange={setDescription}
          />
        </Field>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!ready || create.waiting}>
          {create.waiting ? 'Creating…' : 'Create org'}
        </Button>
      </DialogFooter>
    </form>
  );
}

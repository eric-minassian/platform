/**
 * A body's, a response's or a JSON parameter's type as rows of fields, with
 * what a nested object holds behind a toggle (the console's Collapsible).
 * Closed panels stay in the page, hidden until found, so search indexes
 * them and find in page opens them.
 */
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ericminassian/platform-control-plane/ui/collapsible.tsx';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Inline } from '../inline.tsx';
import { childSummary, type Field, hasChildren, plural, type TypeNode, type Variant } from './tree.ts';

/** Which fields carry a word: the ones to send (`required`), or the ones a response may leave out (`optional`). */
type Mark = 'required' | 'optional';

const toggle =
  'group inline-flex h-6 max-w-full items-center gap-1 rounded-md border pr-2 pl-1 text-xs text-muted-foreground outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid data-open:text-foreground';
const panel =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none';

function Fold({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  return (
    <Collapsible className="mt-1.5">
      <CollapsibleTrigger className={toggle}>
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 transition-transform group-data-open:rotate-90 motion-reduce:transition-none"
        />
        {summary}
      </CollapsibleTrigger>
      <CollapsiblePanel hiddenUntilFound className={panel}>
        <div className="mt-1.5 mb-0.5 ml-[0.4rem] border-l pl-4">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** A note after a field's type, set off from it (types have spaces in them too). */
function Aside({ children }: { children: ReactNode }) {
  return (
    <span className="text-xs text-subtle">
      <span aria-hidden className="mr-2">
        ·
      </span>
      {children}
    </span>
  );
}

function Row({ field, mark }: { field: Field; mark: Mark }) {
  const t = field.type;
  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-mono text-[13px] font-medium break-all text-foreground">{field.name}</span>
        <span className="font-mono text-xs break-words text-muted-foreground">{t.label}</span>
        {t.notes.length > 0 && <Aside>{t.notes.join(', ')}</Aside>}
        {mark === 'required' && field.required && (
          <Aside>
            <span className="font-medium text-warn">required</span>
          </Aside>
        )}
        {mark === 'optional' && !field.required && <Aside>optional</Aside>}
      </div>
      {t.description && (
        <p className="mt-1 text-[13px] text-pretty text-muted-foreground">
          <Inline text={t.description} />
        </p>
      )}
      {hasChildren(t) && (
        <Fold summary={childSummary(t)}>
          <Members node={t} mark={mark} />
        </Fold>
      )}
    </li>
  );
}

function Rest({ rest }: { rest: string }) {
  return (
    <p className="py-2 text-xs text-muted-foreground">
      {rest === 'any' ? (
        'Any other field, of any type.'
      ) : (
        <>
          Any other field, as <span className="font-mono">{rest}</span>.
        </>
      )}
    </p>
  );
}

function VariantItem({ variant, mark }: { variant: Variant; mark: Mark }) {
  const label = <span className="font-mono text-foreground">{variant.label}</span>;
  if (!variant.fields.length && !variant.rest) {
    return (
      <li className="flex h-6 items-center gap-2 text-xs text-muted-foreground">
        {label}
        <span className="text-subtle">no other fields</span>
      </li>
    );
  }
  return (
    <li>
      <Fold
        summary={
          <>
            {label}
            {variant.fields.length > 0 && (
              <span className="text-subtle">{plural(variant.fields.length, 'more field')}</span>
            )}
          </>
        }
      >
        {variant.fields.length > 0 && <Fields fields={variant.fields} mark={mark} />}
        {variant.rest && <Rest rest={variant.rest} />}
      </Fold>
    </li>
  );
}

function Fields({ fields, mark }: { fields: readonly Field[]; mark: Mark }) {
  return (
    <ul className="divide-y">
      {fields.map((f) => (
        <Row key={f.name} field={f} mark={mark} />
      ))}
    </ul>
  );
}

/** What a value holds: its fields, whether it takes others, and the variants it may be. */
function Members({ node, mark }: { node: TypeNode; mark: Mark }) {
  return (
    <>
      {node.fields && node.fields.length > 0 && <Fields fields={node.fields} mark={mark} />}
      {node.rest && <Rest rest={node.rest} />}
      {node.variants && node.variants.length > 0 && (
        <div className={node.fields?.length ? 'border-t py-2.5' : 'py-2.5'}>
          <p className="text-xs text-muted-foreground">
            {node.by ? (
              <>
                The rest depends on <span className="font-mono text-foreground">{node.by}</span>:
              </>
            ) : (
              'One of:'
            )}
          </p>
          <ul className="mt-0.5">
            {node.variants.map((v, i) => (
              <VariantItem key={`${i}:${v.label}`} variant={v} mark={mark} />
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export default function TypeTree({
  node,
  mark,
  folded = false,
}: {
  node: TypeNode;
  mark: Mark;
  /** Behind a toggle of its own, as under a parameter's row. */
  folded?: boolean;
}) {
  return (
    <div className="not-prose api-code text-[13px] leading-normal">
      {!hasChildren(node) ? (
        <p className="flex flex-wrap items-baseline gap-x-2 py-2.5">
          <span className="font-mono text-xs text-muted-foreground">{node.label}</span>
          {node.notes.length > 0 && <Aside>{node.notes.join(', ')}</Aside>}
        </p>
      ) : folded ? (
        <Fold summary={childSummary(node)}>
          <Members node={node} mark={mark} />
        </Fold>
      ) : (
        <Members node={node} mark={mark} />
      )}
    </div>
  );
}

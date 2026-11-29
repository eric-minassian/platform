/**
 * docs/DESIGN.md's decision log, filterable. The rows come from
 * src/generated/decisions.json, rendered from the repo's own Markdown by the
 * site's generator (so their HTML is trusted), with `text` to filter on.
 */
import {
  InputClear,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@ericminassian/platform-control-plane/ui/input.tsx';
import { Search } from 'lucide-react';
import { useDeferredValue, useId, useMemo, useState } from 'react';
import decisions from '../generated/decisions.json';

interface Decision {
  readonly decisionHtml: string;
  readonly whyHtml: string;
  readonly text: string;
}

const ROWS: readonly Decision[] = decisions;
const INDEX = ROWS.map((r) => r.text.toLowerCase());

/** The generator's HTML: inline code and links, styled like the prose around the table. */
const rendered =
  '[&_a]:text-info [&_a]:underline [&_a]:decoration-info/35 [&_a]:underline-offset-[3px] hover:[&_a]:decoration-current [&_code]:rounded-[4px] [&_code]:border [&_code]:bg-muted [&_code]:px-1 [&_code]:py-px [&_code]:font-mono [&_code]:text-[0.86em] [&_code]:[overflow-wrap:anywhere] [&_p+p]:mt-2 [&_ul]:list-disc [&_ul]:pl-5';

export default function DecisionTable() {
  const id = useId();
  const [query, setQuery] = useState('');
  const deferred = useDeferredValue(query);
  const shown = useMemo(() => {
    const terms = deferred.toLowerCase().split(/\s+/).filter(Boolean);
    return ROWS.filter((_, i) => terms.every((t) => INDEX[i]!.includes(t)));
  }, [deferred]);

  return (
    <div className="not-prose my-6 text-[13.5px] leading-relaxed">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <InputGroup className="max-w-80 flex-1 basis-56">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Filter decisions"
            aria-describedby={`${id}-count`}
            placeholder="Filter decisions"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onValueChange={(value) => setQuery(value)}
          />
          <InputClear label="Clear the filter" />
        </InputGroup>
        <span id={`${id}-count`} className="text-[13px] text-muted-foreground tabular" aria-live="polite">
          {shown.length === ROWS.length ? `${ROWS.length} decisions` : `${shown.length} of ${ROWS.length}`}
        </span>
      </div>

      {shown.length > 0 ? (
        <table className="mt-3 w-full border-separate border-spacing-0 overflow-hidden rounded-xl border max-sm:block md:table-fixed">
          <thead className="max-sm:hidden">
            <tr>
              <th
                scope="col"
                className="w-[34%] border-b bg-muted px-4 py-2 text-left text-[12.5px] font-medium text-muted-foreground"
              >
                Decision
              </th>
              <th
                scope="col"
                className="border-b bg-muted px-4 py-2 text-left text-[12.5px] font-medium text-muted-foreground"
              >
                Why
              </th>
            </tr>
          </thead>
          <tbody className="max-sm:block">
            {shown.map((r) => (
              <tr
                key={r.text}
                className="group max-sm:block max-sm:border-b max-sm:px-4 max-sm:py-3 max-sm:last:border-b-0"
              >
                <td
                  className={`px-4 py-2.5 align-top font-medium group-[:not(:last-child)]:border-b max-sm:block max-sm:border-0! max-sm:p-0 ${rendered}`}
                  dangerouslySetInnerHTML={{ __html: r.decisionHtml }}
                />
                <td
                  className={`px-4 py-2.5 align-top text-muted-foreground group-[:not(:last-child)]:border-b max-sm:mt-1.5 max-sm:block max-sm:border-0! max-sm:p-0 ${rendered}`}
                  dangerouslySetInnerHTML={{ __html: r.whyHtml }}
                />
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="mt-4 text-muted-foreground">No decision matches “{query.trim()}”.</p>
      )}
    </div>
  );
}

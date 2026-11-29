/**
 * docs/DESIGN.md's decision log, filterable. The rows come from
 * src/generated/decisions.json, rendered from the repo's own Markdown by the
 * site's generator (so their HTML is trusted), with `text` to filter on.
 */
import { useDeferredValue, useId, useMemo, useState } from 'react';
import decisions from '../generated/decisions.json';
import './ui.css';
import './DecisionTable.css';

interface Decision {
  readonly decisionHtml: string;
  readonly whyHtml: string;
  readonly text: string;
}

const ROWS: readonly Decision[] = decisions;
const INDEX = ROWS.map((r) => r.text.toLowerCase());

export default function DecisionTable() {
  const id = useId();
  const [query, setQuery] = useState('');
  const deferred = useDeferredValue(query);
  const shown = useMemo(() => {
    const terms = deferred.toLowerCase().split(/\s+/).filter(Boolean);
    return ROWS.filter((_, i) => terms.every((t) => INDEX[i]!.includes(t)));
  }, [deferred]);

  return (
    <div className="pd-ui not-content dt">
      <div className="dt-filter">
        <label className="pd-visually-hidden" htmlFor={`${id}-q`}>
          Filter decisions
        </label>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="m10.25 10.25 3.25 3.25"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        <input
          id={`${id}-q`}
          className="pd-input"
          type="search"
          placeholder="Filter decisions"
          value={query}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${id}-count`}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span id={`${id}-count`} className="dt-count" aria-live="polite">
          {shown.length === ROWS.length ? `${ROWS.length} decisions` : `${shown.length} of ${ROWS.length}`}
        </span>
      </div>
      {shown.length > 0 ? (
        <table className="dt-table">
          <thead>
            <tr>
              <th scope="col">Decision</th>
              <th scope="col">Why</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.text}>
                <td className="dt-decision" dangerouslySetInnerHTML={{ __html: r.decisionHtml }} />
                <td dangerouslySetInnerHTML={{ __html: r.whyHtml }} />
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="dt-empty">No decision matches “{query.trim()}”.</p>
      )}
    </div>
  );
}

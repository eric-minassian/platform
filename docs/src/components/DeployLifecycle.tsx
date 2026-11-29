/**
 * One deploy, step by step, from `git push` to the route switch and the
 * health check (architecture/lifecycle.ts), each step linking the code it
 * happens in at the built commit (src/generated/architecture.json).
 */
import { type KeyboardEvent, useId, useRef, useState } from 'react';
import generated from '../generated/architecture.json';
import { LIFECYCLE, PHASES } from './architecture/lifecycle.ts';
import type { ArchitectureData } from './architecture/model.ts';
import { Inline, RepoPath } from './inline.tsx';
import './ui.css';
import './DeployLifecycle.css';

const data = generated as unknown as ArchitectureData;
const LAST = LIFECYCLE.length - 1;

export default function DeployLifecycle() {
  const [current, setCurrent] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const detailId = useId();
  const step = LIFECYCLE[current]!;
  const code = data.lifecycle[step.id] ?? [];

  const go = (i: number, focus = false) => {
    const next = Math.min(LAST, Math.max(0, i));
    setCurrent(next);
    if (focus) list.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (delta) {
      e.preventDefault();
      go(current + delta, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      go(e.key === 'Home' ? 0 : LAST, true);
    }
  };

  return (
    <div className="pd-ui not-content dl-wrap">
      <div className="dl">
        <ol ref={list} className="dl-steps" aria-label="Deploy steps" onKeyDown={onKey}>
          {LIFECYCLE.map((s, i) => (
            <li key={s.id} data-state={i < current ? 'done' : i === current ? 'current' : 'next'}>
              <button
                type="button"
                aria-current={i === current ? 'step' : undefined}
                aria-controls={detailId}
                tabIndex={i === current ? 0 : -1}
                onClick={() => go(i)}
              >
                <span className="dl-num">{i + 1}</span>
                <span className="dl-name">
                  <span className="dl-title">{s.title}</span>
                  <span className="dl-phase">{PHASES[s.phase]}</span>
                </span>
              </button>
            </li>
          ))}
        </ol>

        <section id={detailId} className="dl-detail" aria-label={`Step ${current + 1}: ${step.title}`}>
          <p className="pd-visually-hidden" aria-live="polite">
            Step {current + 1} of {LIFECYCLE.length}: {step.title}
          </p>
          <p className="dl-where" aria-hidden="true">
            <span>
              Step {current + 1} of {LIFECYCLE.length}
            </span>
            <span>·</span>
            <span>{PHASES[step.phase]}</span>
          </p>
          <h3>{step.title}</h3>
          <p className="dl-text">
            <Inline text={step.text} />
          </p>
          {code.length > 0 && (
            <ul className="dl-code" aria-label="Where it happens">
              {code.map((c) => (
                <li key={`${c.path}:${c.line ?? ''}`}>
                  <a href={c.url}>
                    <RepoPath path={c.path} />
                    {c.line ? <span>:{c.line}</span> : null}
                  </a>
                </li>
              ))}
            </ul>
          )}
          <div className="dl-nav">
            <button type="button" className="pd-btn" disabled={current === 0} onClick={() => go(current - 1)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M10 3.5 5.5 8l4.5 4.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Previous
            </button>
            <button
              type="button"
              className="pd-btn"
              disabled={current === LAST}
              onClick={() => go(current + 1)}
            >
              Next
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M6 3.5 10.5 8 6 12.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

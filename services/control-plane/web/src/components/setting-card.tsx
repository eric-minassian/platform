/**
 * One setting of a record (an app's, an org's) as a card: its title and
 * what it means above the field, and a band below with a note and the
 * setting's own Save, enabled once it changes.
 */
import type { ReactNode } from 'react';
import { Panel } from './page.tsx';
import { Button } from './ui/button.tsx';
import { Field, FieldDescription, FieldLabel } from './ui/field.tsx';

export function SettingCard({
  title,
  description,
  note,
  changed,
  invalid,
  saving,
  onSave,
  onDiscard,
  children,
}: {
  title: string;
  description: ReactNode;
  note: ReactNode;
  changed: boolean;
  invalid: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  children: ReactNode;
}) {
  return (
    <form
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !invalid) onSave();
      }}
    >
      <Panel
        footer={
          <>
            <span className="min-w-0 flex-1">{note}</span>
            {changed && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Discard ${title.toLowerCase()} changes`}
                onClick={onDiscard}
              >
                Discard
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              aria-label={`Save ${title.toLowerCase()}`}
              disabled={saving || !changed || invalid}
            >
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      >
        <Field invalid={invalid} className="gap-0">
          <h2>
            <FieldLabel className="text-base font-semibold tracking-tight select-auto">{title}</FieldLabel>
          </h2>
          <FieldDescription className="mt-1.5 mb-4 text-sm">{description}</FieldDescription>
          {children}
        </Field>
      </Panel>
    </form>
  );
}

/** A danger zone's card: tinted red, its action at the right of the band below. */
export const dangerPanel = 'border-bad-mark/40 [&>footer]:border-bad-mark/25 [&>footer]:bg-bad-mark/6';

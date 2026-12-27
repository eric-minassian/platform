/**
 * An app's secrets on all its stages at once, from what each stage answers of its own: a row per
 * name, and under each stage whether it reads a value there, whose, and since when.
 */
import type { SecretInfo, SecretsResponse } from '@ericminassian/platform-core';

export interface SecretCell {
  readonly stage: string;
  /** Its live deployment declares it. */
  readonly declared: boolean;
  /** The value set for this stage alone. */
  readonly own: SecretInfo | undefined;
  /** The value every stage without its own reads. */
  readonly shared: SecretInfo | undefined;
}

export interface SecretRow {
  readonly name: string;
  readonly description: string | undefined;
  readonly declared: boolean;
  /** By stage; one whose secrets couldn't be read, or are still being read, has none. */
  readonly cells: ReadonlyMap<string, SecretCell>;
}

/** The value a stage reads: its own before the shared one. */
export const valueOf = (cell: SecretCell): SecretInfo | undefined => cell.own ?? cell.shared;

/** The stage's code asks for it and nothing answers: the issue "… isn't set on …". */
export const isMissing = (cell: SecretCell): boolean => cell.declared && valueOf(cell) === undefined;

/** A row for every secret a stage declares or has a value for: the declared first, each by name. */
export const secretRows = (read: ReadonlyMap<string, SecretsResponse>): ReadonlyArray<SecretRow> => {
  const stages = [...read];
  const names = new Set(
    stages.flatMap(([, answer]) => [...answer.declared, ...answer.secrets.map((secret) => secret.name)]),
  );
  return [...names]
    .map((name): SecretRow => {
      const cells = new Map(
        stages.map(([stage, answer]): [string, SecretCell] => {
          const of = (scope: SecretInfo['scope']) =>
            answer.secrets.find((secret) => secret.name === name && secret.scope === scope);
          return [
            stage,
            { stage, declared: answer.declared.includes(name), own: of('stage'), shared: of('shared') },
          ];
        }),
      );
      return {
        name,
        description: stages
          .map(([, answer]) => answer.descriptions?.[name])
          .find((said) => said !== undefined),
        declared: [...cells.values()].some((cell) => cell.declared),
        cells,
      };
    })
    .toSorted((a, b) => Number(b.declared) - Number(a.declared) || a.name.localeCompare(b.name));
};

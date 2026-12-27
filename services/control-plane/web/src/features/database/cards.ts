/**
 * The documents on a phone, a card each: what it's called, how it stands or when it was, and the
 * one more thing that says which it is. A tap opens it.
 */
import type { Html } from 'effect/ui/html';
import { type Change, isNew } from '#domain/change';
import {
  cellOf,
  type Document,
  type Field,
  headingField,
  problemsIn,
  statusTone,
  type Structure,
} from '#domain/documents';
import { relTime } from '#domain/format';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { type Cell, EditorMessage } from './editorModel.ts';
import { statusValue } from './grid.ts';
import { isAsked, type Row, rowName, shown } from './rows.ts';

type H = Html.H<EditorMessage>;

export const CARDS_ID = 'data-cards';

/** Which fields a card shows, chosen once for the collection. */
interface Face {
  readonly heading: Field | undefined;
  readonly status: Field | undefined;
  readonly moment: Field | undefined;
  readonly detail: Field | undefined;
}

const faces = new WeakMap<Structure, Face>();
const faceOf = (structure: Structure): Face => {
  const kept = faces.get(structure);
  if (kept !== undefined) return kept;
  const face = findFace(structure);
  faces.set(structure, face);
  return face;
};
const findFace = (structure: Structure): Face => {
  const fields = structure.fields.filter((f) => !f.sealed);
  const heading = headingField(fields);
  const status =
    fields.find((f) => f.shape.kind === 'enum' && f.name === 'status') ??
    fields.find((f) => f.shape.kind === 'enum');
  const moment = fields.find((f) => (f.shape.kind === 'datetime' || f.shape.kind === 'epoch') && !f.ttl);
  const rest = fields.filter(
    (f) => f !== heading && f !== status && f !== moment && f.name !== 'id' && f.role === undefined,
  );
  return {
    heading,
    status,
    moment,
    detail:
      rest.find((f) => f.shape.kind === 'list') ??
      rest.find((f) => f.shape.kind === 'url') ??
      rest.find((f) => f.shape.kind === 'string'),
  };
};

export const cards = (
  h: H,
  options: {
    readonly rows: ReadonlyArray<Row>;
    readonly changes: ReadonlyMap<string, Change>;
    readonly structure: Structure;
    readonly open: string | undefined;
    readonly left: ReadonlyArray<Cell>;
    /** What the cards' heights are kept under, for the ones that stand in for them. */
    readonly held: string;
  },
) => {
  const face = faceOf(options.structure);
  return h.ul
    .key('cards')
    .id(CARDS_ID)
    .class('db-cards')
    .onMount(HoldsHeights({ key: options.held, parts: '.db-dcard' }))
    .children(
      options.rows.map((row) =>
        h.lazy(
          card,
          row,
          options.changes.get(row.id),
          options.structure,
          face,
          options.open === row.id,
          options.left,
        ),
      ),
    );
};

const text = (field: Field | undefined, document: Document): string =>
  field === undefined || document[field.name] === undefined || document[field.name] === null
    ? ''
    : cellOf(field, document[field.name]).text;

/** How long ago it was; the document has the moment itself. */
const agoOf = (field: Field | undefined, document: Document): string => {
  const value = field === undefined ? undefined : document[field.name];
  const at = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) && Math.abs(at) < 8.64e15 ? relTime(new Date(at).toISOString()) : '';
};

const card = (
  h: H,
  row: Row,
  change: Change | undefined,
  structure: Structure,
  face: Face,
  open: boolean,
  left: ReadonlyArray<Cell>,
) => {
  const document = shown(row, change);
  const name = rowName({ ...row, document }, structure);
  const missing = problemsIn(document, structure).find(
    (p) => p.missing && !isAsked(left, row.id, String(p.path[0])),
  );
  const heading = text(face.heading, document);
  const status = face.status === undefined ? undefined : document[face.status.name];
  const toned = face.status !== undefined && statusTone(face.status, status) !== undefined;
  const button = h.button
    .class('db-dcard')
    .attrs({
      type: 'button',
      'data-item': row.id,
      'data-row-main': '',
      'data-change': change?.kind,
      'aria-current': open ? 'true' : undefined,
    })
    .on('click', EditorMessage.OpenedRow({ id: row.id }))
    .children(
      h.span
        .class('db-dcard-top')
        .children(
          h.span.class('mono min-w-0 truncate').children(name),
          change === undefined
            ? null
            : h.span
                .class('db-dcard-change')
                .children(
                  isNew(row.id) ? 'New' : change.kind === 'delete' ? 'Marked for deletion' : 'Edited',
                ),
          h.span
            .class('db-dcard-end')
            .children(
              toned && face.status !== undefined
                ? statusValue(h, face.status, status, String(status))
                : agoOf(face.moment, document),
            ),
        ),
      heading === '' ? null : h.span.class('db-dcard-title').children(heading),
      missing !== undefined
        ? h.span
            .class('db-dcard-detail')
            .attr('data-tone', 'bad')
            .children(Icon(h, 'circle-exclamation-point', 's'), `${missing.path.join('.')} missing`)
        : text(face.detail, document) === ''
          ? null
          : h.span.class('db-dcard-detail').children(text(face.detail, document)),
    );
  return h.li.key(row.id).children(button);
};

export const cardsLoading = (h: H, held: string) =>
  h.div
    .key('loading')
    .class('db-cards')
    .attr('aria-hidden', 'true')
    .children(
      heldRows(held, 7).map((room, i) =>
        h.div
          .key(String(i))
          .class('db-dcard')
          .style(room)
          .children(
            h.span.class('skeleton block h-2.5 w-2/5'),
            h.span.class('skeleton block h-3 w-4/5'),
            h.span.class('skeleton block h-2.5 w-3/5'),
          ),
      ),
    );

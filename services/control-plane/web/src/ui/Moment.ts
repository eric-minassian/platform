/**
 * A list's moment in its column (`listMomentFormat`): today's by its time, an
 * earlier day's with its date before it. A list that has an earlier day's
 * rows right-aligns the column, as it does numbers, so the times line up down
 * it whether a date stands before them or not.
 */
import type { Html } from 'effect/ui/html';
import type { ListMoment } from '#domain/format';

export const Moment = <M>(h: Html.H<M>, moment: ListMoment, iso: string) =>
  h.time
    .class('moment tabular')
    .attrs({ datetime: iso, title: moment.full })
    .children(moment.day === undefined ? moment.time : `${moment.day}, ${moment.time}`);

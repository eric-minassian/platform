/**
 * A list's moment in its column (`listMomentFormat`): today's by its time, an
 * earlier day's with its date before it. A list that has an earlier day's
 * rows right-aligns the column, as it does numbers, so the times line up down
 * it whether a date stands before them or not. A list with a row for each day
 * over its moments (`headed`, as Logs and the alerts' history) shows the time
 * alone, its day said to a screen reader.
 */
import type { Html } from 'effect/ui/html';
import type { ListMoment } from '#domain/format';

export const Moment = <M>(h: Html.H<M>, moment: ListMoment, iso: string, headed = false) =>
  h.time
    .class('moment tabular')
    .attrs({ datetime: iso, title: moment.full })
    .children(
      moment.day === undefined
        ? moment.time
        : headed
          ? [h.span.class('sr-only').children(`${moment.day}, `), moment.time]
          : `${moment.day} ${moment.time}`,
    );

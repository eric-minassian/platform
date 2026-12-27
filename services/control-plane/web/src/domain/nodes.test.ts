import { describe, expect, it } from '@effect/vitest';
import { pickedOnMap } from './nodes.ts';

describe('what an address says is picked on the map', () => {
  it('has its name and its mark before the map is read', () => {
    expect(pickedOnMap('queue:refresh')).toEqual({ name: 'refresh', icon: 'list-checks', mono: true });
    expect(pickedOnMap('edge')).toEqual({ name: 'Edge', icon: 'globe', mono: false });
    expect(pickedOnMap('edge>server')).toEqual({ name: 'Edge → Server', icon: 'route', mono: false });
  });

  it('a part the stage doesn’t declare is named alone: its mark comes with what it would add', () => {
    expect(pickedOnMap('new:realtime')).toEqual({ name: 'Realtime', mono: false });
  });
});

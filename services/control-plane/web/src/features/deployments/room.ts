/**
 * What a deployment's page holds the room of its sections under while they're read (`ui/held.ts`):
 * the deployment, and for one never opened here the last one opened.
 */
import { sectionRoom, type UsualSection } from '../../ui/held.ts';
import { CHANGED } from './Changed.ts';

const LIKE = 'deployment';

/** What one has the first time any is opened. */
const USUAL: ReadonlyArray<UsualSection> = [
  { title: CHANGED, height: 72, phone: 92 },
  { title: 'Impact', height: 344, phone: 557 },
  { title: 'Build', height: 226, phone: 259 },
  { title: 'Manifest', height: 21, phone: 40 },
];

export const deploymentRoom = (app: string, id: string) => ({
  key: `deployment:${app}/deployments/${id}`,
  like: LIKE,
  usual: USUAL,
});

/** The room one of its sections keeps until everything in it is read. */
export const deploymentPart = (app: string, id: string, title: string, reading: boolean) => {
  const { key, like, usual } = deploymentRoom(app, id);
  return sectionRoom(key, title, reading, like, usual);
};

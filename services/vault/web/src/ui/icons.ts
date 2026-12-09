/** The vault's icons: Lucide's (lucide.dev, ISC), on its 24px grid. Only the ones named here reach the bundle. */
import {
  ArrowLeft,
  Check,
  CircleCheck,
  CircleX,
  Copy,
  Download,
  type IconNode,
  Info,
  KeyRound,
  LockKeyhole,
  LockOpen,
  Plus,
  ShieldCheck,
  Trash,
  TriangleExclamationPoint,
} from 'lucide';

export const ICONS = {
  back: ArrowLeft,
  check: Check,
  copy: Copy,
  download: Download,
  info: Info,
  key: KeyRound,
  lock: LockKeyhole,
  ok: CircleCheck,
  plus: Plus,
  remove: Trash,
  shield: ShieldCheck,
  unlocked: LockOpen,
  warn: TriangleExclamationPoint,
  bad: CircleX,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;

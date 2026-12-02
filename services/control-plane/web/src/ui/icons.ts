/**
 * The console's icons, as shapes on a 16px grid stroked at 1.5px.
 *
 * Most are Cloudscape's (github.com/cloudscape-design/components,
 * src/icon/icons, @ 1e7ec25), Copyright Amazon.com, Inc. or its affiliates,
 * used under the Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0).
 * Their nested groups are flattened, and their stroke and fill classes are
 * written as attributes. The console draws its own in the same style for
 * what Cloudscape has no icon for: `browser`, `broadcast`, `checklist`,
 * `chevrons-up-down`, `coin`, `database`, `gauge`, `git-branch`, `git-commit`,
 * `git-pull-request`, `layers`, `line-chart`,
 * `live`, `mark`, `pointer`, `pulse`, `server` and `waterfall`.
 */

interface Paint {
  readonly fill?: string;
  readonly stroke?: string;
  readonly 'stroke-linejoin'?: string;
  readonly 'clip-path'?: string;
  readonly pathLength?: string;
  readonly 'stroke-dasharray'?: string;
  readonly 'stroke-dashoffset'?: string;
}

export type Shape =
  | readonly ['path', Paint & { readonly d: string }]
  | readonly ['circle', Paint & { readonly cx: string; readonly cy: string; readonly r: string }]
  | readonly [
      'ellipse',
      Paint & { readonly cx: string; readonly cy: string; readonly rx: string; readonly ry: string },
    ]
  | readonly [
      'rect',
      Paint & {
        readonly x: string;
        readonly y: string;
        readonly width: string;
        readonly height: string;
        readonly rx?: string;
      },
    ];

export const ICONS = {
  'add-plus': [
    ['path', { d: 'M2.01001 8H14.01' }],
    ['path', { d: 'M8 14L8.01 2' }],
  ],
  'anchor-link': [
    ['path', { d: 'M5 8H11', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M7 12H5C2.79 12 1 10.21 1 8C1 5.79 2.79 4 5 4H7', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 12H11C13.21 12 15 10.21 15 8C15 5.79 13.21 4 11 4H9', 'stroke-linejoin': 'round' }],
  ],
  'angle-down': [['path', { d: 'M2 5L8 11L14 5', 'stroke-linejoin': 'round' }]],
  'angle-left': [['path', { d: 'M11 2L5 8L11 14', 'stroke-linejoin': 'round' }]],
  'angle-right': [['path', { d: 'M5 2L11 8L5 14', 'stroke-linejoin': 'round' }]],
  'angle-up': [['path', { d: 'M2 11L8 5L14 11', 'stroke-linejoin': 'round' }]],
  'arrow-down': [
    ['path', { d: 'M3 9L8 14L13 9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 14V1', 'stroke-linejoin': 'round' }],
  ],
  'arrow-left': [
    ['path', { d: 'M7 3L2 8L7 13', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M2 8H15', 'stroke-linejoin': 'round' }],
  ],
  'arrow-right': [
    ['path', { d: 'M9 3L14 8L9 13', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M14 8H1', 'stroke-linejoin': 'round' }],
  ],
  'arrow-up': [
    ['path', { d: 'M13 7L8 2L3 7', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 2V15', 'stroke-linejoin': 'round' }],
  ],
  'backward-10-seconds': [
    [
      'path',
      {
        d: 'M5.94997 14.01H4.98997C4.42997 14.01 3.96997 13.55 3.96997 12.99V10.03C3.96997 9.47001 4.41997 9.02001 4.97997 9.01001H5.93997C6.49997 9.01001 6.95997 9.46001 6.95997 10.03V12.99C6.95997 13.55 6.49997 14.01 5.93997 14.01H5.94997Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M1 9V14' }],
    ['path', { d: 'M1 0V5H6', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M9.97593 15C12.8862 14.0994 15 11.3772 15 8.16374C15 4.20322 11.8038 1 7.85193 1C5.08806 1 2.68895 2.57421 1.5 4.87539',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  'bar-chart': [
    ['path', { d: 'M14 14L2 14L2 2', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M5 11L5 7' }],
    ['path', { d: 'M8 11L8 5' }],
    ['path', { d: 'M11 11L11 3' }],
  ],
  broadcast: [
    ['circle', { cx: '8', cy: '8', r: '1.25', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M5.2 10.8A4 4 0 0 1 5.2 5.2' }],
    ['path', { d: 'M10.8 5.2A4 4 0 0 1 10.8 10.8' }],
    ['path', { d: 'M3 13A7 7 0 0 1 3 3' }],
    ['path', { d: 'M13 3A7 7 0 0 1 13 13' }],
  ],
  browser: [
    ['rect', { x: '1.5', y: '2.5', width: '13', height: '11', rx: '1' }],
    ['path', { d: 'M1.5 5.5H14.5' }],
  ],
  bug: [
    [
      'path',
      {
        d: 'M12 5.70996C12 3.50082 10.2091 1.70996 8 1.70996C5.79086 1.70996 4 3.50082 4 5.70996V9.70996C4 11.9191 5.79086 13.71 8 13.71C10.2091 13.71 12 11.9191 12 9.70996V5.70996Z',
      },
    ],
    ['path', { d: 'M15 8.70996H12' }],
    ['path', { d: 'M4 8.70996H1' }],
    ['path', { d: 'M12 6L4 6' }],
    ['path', { d: 'M15 3.63L12 5.71' }],
    ['path', { d: 'M15 13.78L12 11.71' }],
    ['path', { d: 'M1 3.63L4 5.71' }],
    ['path', { d: 'M1 13.78L4 11.71' }],
  ],
  calendar: [
    ['path', { d: 'M14 8V2H2V14H8', 'stroke-linejoin': 'round' }],
    [
      'rect',
      {
        x: '2',
        y: '2',
        width: '12',
        height: '12',
        'clip-path': 'inset(50% 0 0 50%) view-box',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M4 6V4H6V6H4Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M7 6V4H9V6H7Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M10 6V4H12V6H10Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M4 9V7H6V9H4Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M7 9V7H9V9H7Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M4 12V10H6V12H4Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M7 12V10H9V12H7Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M10 9V7H12V9H10Z', fill: 'currentColor', stroke: 'none' }],
  ],
  check: [['path', { d: 'M1 9L5 13L15 2', 'stroke-linejoin': 'round' }]],
  checklist: [
    ['path', { d: 'M1.5 3.5L3 5L5.5 2', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 3.5H14.5' }],
    ['path', { d: 'M1.5 11L3 12.5L5.5 9.5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 11H14.5' }],
  ],
  'chevrons-up-down': [
    ['path', { d: 'M5 6L8 3L11 6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M5 10L8 13L11 10', 'stroke-linejoin': 'round' }],
  ],
  close: [
    ['path', { d: 'M2 1.70996L14 13.71', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M2 13.71L14 1.70996', 'stroke-linejoin': 'round' }],
  ],
  coin: [
    ['circle', { cx: '8', cy: '8', r: '6.5' }],
    [
      'path',
      {
        d: 'M10 5.8C9.6 5.3 8.9 5 8 5C6.9 5 6 5.6 6 6.5C6 8.5 10 7.5 10 9.5C10 10.4 9.1 11 8 11C7.1 11 6.4 10.7 6 10.2',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M8 3.8V5' }],
    ['path', { d: 'M8 11V12.2' }],
  ],
  copy: [
    ['path', { d: 'M15 5H5V15H15V5Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M13 1H1V12', 'stroke-linejoin': 'round' }],
  ],
  database: [
    ['ellipse', { cx: '8', cy: '3.5', rx: '5.5', ry: '2' }],
    ['path', { d: 'M2.5 3.5V12.5C2.5 13.6 4.96 14.5 8 14.5C11.04 14.5 13.5 13.6 13.5 12.5V3.5' }],
    ['path', { d: 'M2.5 8C2.5 9.1 4.96 10 8 10C11.04 10 13.5 9.1 13.5 8' }],
  ],
  dot: [['circle', { cx: '8', cy: '8', r: '1.5', fill: 'currentColor', stroke: 'none' }]],
  download: [
    ['path', { d: 'M1 15H15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M13 6L8 11L3 6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 10V1', 'stroke-linejoin': 'round' }],
  ],
  'drag-indicator': [
    ['circle', { cx: '5.5', cy: '2.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '5.5', cy: '13.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '5.5', cy: '8', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '10.5', cy: '2.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '10.5', cy: '13.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '10.5', cy: '8', r: '1.5', fill: 'currentColor', stroke: 'none' }],
  ],
  edit: [
    ['path', { d: 'M6.19 13.275L2 13.975' }],
    ['path', { d: 'M2 13.975L2.7 9.785' }],
    [
      'path',
      {
        d: 'M2.7 9.785L9.89999 2.585C10.68 1.805 11.95 1.805 12.73 2.585L13.39 3.245C14.17 4.025 14.17 5.295 13.39 6.075L6.19 13.275',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M9 3.995L12 6.995', 'stroke-linejoin': 'round' }],
  ],
  ellipsis: [
    ['circle', { cx: '8', cy: '2.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '8', cy: '13.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '8', cy: '8', r: '1.5', fill: 'currentColor', stroke: 'none' }],
  ],
  envelope: [
    ['path', { d: 'M1 3L8 9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 3L8 9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 3H1V13H15V3Z', 'stroke-linejoin': 'round' }],
  ],
  'exit-full-screen': [
    ['path', { d: 'M1 10.01H6V15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 15V10H15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 1V6H1', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 6H10V1', 'stroke-linejoin': 'round' }],
  ],
  expand: [
    ['path', { d: 'M14 7L14 2L9 2', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 6L14 2', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6.99023 14L2.00024 14L2.00024 9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 10L2 14', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 14L14 14L14 9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 10L14 14', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M2 6.99023L2 2.00024L7 2.00024', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 6L2 2', 'stroke-linejoin': 'round' }],
  ],
  eye: [
    ['path', { d: 'M1 8C1 8 3.5 3.5 8 3.5C12.5 3.5 15 8 15 8C15 8 12.5 12.5 8 12.5C3.5 12.5 1 8 1 8Z' }],
    [
      'path',
      {
        d: 'M8 10C9.10457 10 10 9.10457 10 8C10 6.89543 9.10457 6 8 6C6.89543 6 6 6.89543 6 8C6 9.10457 6.89543 10 8 10Z',
      },
    ],
  ],
  external: [
    ['path', { d: 'M13 9.01172V3.01172H7', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M13.02 3L7 9.01', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M3 5.01172V13.0117H9H11.01', 'stroke-linejoin': 'round' }],
  ],
  file: [
    ['path', { d: 'M13 15H3V1H9L13 5V15Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 1V6H13', 'stroke-linejoin': 'round' }],
  ],
  filter: [['path', { d: 'M1 3L6 8V15L10 13V8L15 3V1H1V3Z', 'stroke-linejoin': 'round' }]],
  flag: [
    ['path', { d: 'M1.98999 16V1', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M2 2.14005C6 4.85005 10 -0.849945 14 1.86006V9.14005C10 6.25005 6 11.7501 2 8.86006',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  folder: [['path', { d: 'M15 5V14H2V2H8L9 4H14C14.55 4 15 4.45 15 5Z', 'stroke-linejoin': 'round' }]],
  'folder-open': [
    [
      'path',
      { d: 'M2 7V2H8L9 4H14C14.55 4 15 4.45 15 5V13C15 13.55 14.55 14 14 14H13', 'stroke-linejoin': 'round' },
    ],
    ['path', { d: 'M1 7H11' }],
    ['path', { d: 'M3 14H14' }],
    ['path', { d: 'M1 7L3 14' }],
    ['path', { d: 'M11 7L14 14' }],
  ],
  'forward-10-seconds': [
    [
      'path',
      {
        d: 'M13.95 14.01H12.99C12.43 14.01 11.97 13.55 11.97 12.99V10.03C11.97 9.47001 12.42 9.02001 12.98 9.01001H13.94C14.5 9.01001 14.96 9.46001 14.96 10.03V12.99C14.96 13.55 14.5 14.01 13.94 14.01H13.95Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M9 9V14' }],
    ['path', { d: 'M15 0V5H10', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M6.02407 15C3.11379 14.0994 1 11.3772 1 8.16374C1 4.20322 4.19621 1 8.14807 1C10.9119 1 13.311 2.57421 14.5 4.87539',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  'full-screen': [
    ['path', { d: 'M6 15H1V10', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 10V15H10', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M1 6V1H6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 1H15V6', 'stroke-linejoin': 'round' }],
  ],
  gauge: [
    ['path', { d: 'M2.4 12.5A6.5 6.5 0 1 1 13.6 12.5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 9L10.5 5.5' }],
    ['circle', { cx: '8', cy: '9.5', r: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  'git-branch': [
    ['circle', { cx: '4', cy: '3.5', r: '1.75' }],
    ['circle', { cx: '4', cy: '12.5', r: '1.75' }],
    ['circle', { cx: '12', cy: '5', r: '1.75' }],
    ['path', { d: 'M4 5.25V10.75' }],
    ['path', { d: 'M12 6.75C12 9.5 8 9 4.6 10.9', 'stroke-linejoin': 'round' }],
  ],
  'git-commit': [
    ['circle', { cx: '8', cy: '8', r: '2.5' }],
    ['path', { d: 'M1 8H5.5' }],
    ['path', { d: 'M10.5 8H15' }],
  ],
  'git-pull-request': [
    ['circle', { cx: '4', cy: '3.5', r: '1.75' }],
    ['circle', { cx: '4', cy: '12.5', r: '1.75' }],
    ['circle', { cx: '12', cy: '12.5', r: '1.75' }],
    ['path', { d: 'M4 5.25V10.75' }],
    ['path', { d: 'M12 10.75V5.5C12 4.4 11.1 3.5 10 3.5H7.5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 2L7.5 3.5L9 5', 'stroke-linejoin': 'round' }],
  ],
  globe: [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['ellipse', { cx: '8', cy: '8', rx: '3', ry: '7' }],
    ['path', { d: 'M1 8H15', 'stroke-linejoin': 'round' }],
  ],
  'grid-view': [
    ['path', { d: 'M6 10H2V14H6V10Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M14 10H10V14H14V10Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 2H2V6H6V2Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M14 2H10V6H14V2Z', 'stroke-linejoin': 'round' }],
  ],
  group: [
    ['path', { d: 'M15 16V14C15 12.8954 14.1046 12 13 12H9C7.89543 12 7 12.8954 7 14V16' }],
    ['circle', { cx: '11.25', cy: '6.75', r: '2.25' }],
    [
      'path',
      {
        d: 'M6.25443 8.98999H3.00012C1.89279 8.98999 0.995117 9.88766 0.995117 10.995V12.995H1.00512V10.995C1.00512 9.89318 1.89831 8.99999 3.00012 8.99999H6.26112C6.25889 8.99666 6.25666 8.99333 6.25443 8.98999Z',
        fill: 'currentColor',
      },
    ],
    ['circle', { cx: '4.25', cy: '4.25', r: '2.25' }],
  ],
  history: [
    ['path', { d: 'M1 0L1 5L6 4.95999', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M1 8C1 11.87 4.13 15 8 15C11.87 15 15 11.87 15 8C15 4.13 11.87 1 8 1C5.21 1 2.80001 2.63 1.67001 5',
      },
    ],
    ['path', { d: 'M9 4V9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 9H5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 9h0.01' }],
  ],
  'insert-row': [
    ['path', { d: 'M6 11H1V2H15V6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M12 7V15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 11H16', 'stroke-linejoin': 'round' }],
  ],
  key: [
    [
      'path',
      {
        d: 'M10 1C7.24 1 5 3.24 5 6C5 6.69 5.13999 7.35 5.39999 7.96L1 12.36V15.01H5V13.01H8V10.59C8.61 10.86 9.29 11.01 10 11.01C12.76 11.01 15 8.77 15 6.01C15 3.25 12.76 1.01 10 1.01V1Z',
        'stroke-linejoin': 'round',
      },
    ],
    [
      'path',
      {
        d: 'M10.5 7C11.3284 7 12 6.32843 12 5.5C12 4.67157 11.3284 4 10.5 4C9.67157 4 9 4.67157 9 5.5C9 6.32843 9.67157 7 10.5 7Z',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  ],
  keyboard: [
    ['path', { d: 'M15 2H1V14H15V2Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M4 5H6' }],
    ['path', { d: 'M7 5H9' }],
    ['path', { d: 'M10 5H12' }],
    ['path', { d: 'M4 8H6' }],
    ['path', { d: 'M7 8H9' }],
    ['path', { d: 'M10 8H12' }],
    ['path', { d: 'M4 11H12' }],
  ],
  layers: [
    ['path', { d: 'M8 1.5L14.5 5L8 8.5L1.5 5L8 1.5Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M1.5 8L8 11.5L14.5 8', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M1.5 11L8 14.5L14.5 11', 'stroke-linejoin': 'round' }],
  ],
  'light-dark': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    [
      'path',
      {
        d: 'M8 15C11.866 15 15 11.866 15 8C15 4.13401 11.866 1 8 1V15Z',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  ],
  'line-chart': [
    ['path', { d: 'M1.5 1.5V14.5H14.5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M4 11L7 7L9.5 9L13.5 4', 'stroke-linejoin': 'round' }],
  ],
  'list-view': [
    ['path', { d: 'M5 3H15' }],
    ['path', { d: 'M5 8H15' }],
    ['path', { d: 'M5 13H15' }],
    ['path', { d: 'M2.01 3.01H2V3H2.01V3.01Z', fill: 'currentColor' }],
    ['path', { d: 'M2.01 8.01H2V8H2.01V8.01Z', fill: 'currentColor' }],
    ['path', { d: 'M2.01 13.01H2V13H2.01V13.01Z', fill: 'currentColor' }],
  ],
  live: [
    ['circle', { cx: '8', cy: '8', r: '2.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '8', cy: '8', r: '6' }],
  ],
  'lock-private': [
    [
      'path',
      {
        d: 'M12 7H4C3.44772 7 3 7.44772 3 8V14C3 14.5523 3.44772 15 4 15H12C12.5523 15 13 14.5523 13 14V8C13 7.44772 12.5523 7 12 7Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M5 7V4C5 2.35 6.35 1 8 1C9.65 1 11 2.35 11 4V7', 'stroke-linejoin': 'round' }],
  ],
  mark: [
    ['rect', { x: '1.5', y: '1.5', width: '13', height: '13', rx: '3' }],
    ['rect', { x: '5.5', y: '5.5', width: '5', height: '5', rx: '1', fill: 'currentColor', stroke: 'none' }],
  ],
  menu: [
    ['path', { d: 'M15 3H1', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 8H1', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M15 13H1', 'stroke-linejoin': 'round' }],
  ],
  multiscreen: [
    ['path', { d: 'M15 5H5V12H15V5Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M11 3V1.01001L1.01 1L1 8H2.998', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 12V15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M7 15H13', 'stroke-linejoin': 'round' }],
  ],
  notification: [
    [
      'path',
      {
        d: 'M14 12H2C1.61 12 1.36999 11.56 1.58999 11.24L4 8V5C4 2.79 5.79 1 8 1C10.21 1 12 2.79 12 5V8L14.41 11.24C14.63 11.57 14.39 12 14 12Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M6 13C6 14.1 6.9 15 8 15C9.1 15 10 14.1 10 13', 'stroke-linejoin': 'round' }],
  ],
  pause: [
    ['path', { d: 'M5 2V14', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M11 2V14', 'stroke-linejoin': 'round' }],
  ],
  play: [
    ['path', { d: 'M4 13.03L12 8.03003L4 3.03003V13.03Z', fill: 'currentColor', 'stroke-linejoin': 'round' }],
  ],
  pointer: [
    ['path', { d: 'M6 6L13.5 9L10.5 10.5L9 13.5L6 6Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M3 3L4.2 4.2' }],
    ['path', { d: 'M6 1.5V3' }],
    ['path', { d: 'M1.5 6H3' }],
  ],
  pulse: [['path', { d: 'M1 8.5H4L6 3.5L10 12.5L12 8.5H15', 'stroke-linejoin': 'round' }]],
  refresh: [
    ['path', { d: 'M15 0V5L10 4.95999', 'stroke-linejoin': 'round' }],
    [
      'path',
      { d: 'M15 8C15 11.87 11.87 15 8 15C4.13 15 1 11.87 1 8C1 4.13 4.13 1 8 1C10.79 1 13.2 2.63 14.33 5' },
    ],
  ],
  remove: [
    ['path', { d: 'M1 5H15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M13 5L12 15H4L3 5', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M5 5V2H11V5', 'stroke-linejoin': 'round' }],
  ],
  script: [
    ['path', { d: 'M5 4L1 8L5 12', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M11 4L15 8L11 12', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M7 13L9 3' }],
  ],
  search: [
    ['path', { d: 'M11 11L15 15', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M7 12C9.76142 12 12 9.76142 12 7C12 4.23858 9.76142 2 7 2C4.23858 2 2 4.23858 2 7C2 9.76142 4.23858 12 7 12Z',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  security: [
    [
      'path',
      {
        d: 'M8 1C6.29 2.53 4.13 3.32 2 3.48V6.95999C2 9.00999 2.76001 10.84 3.71001 12.1C4.63001 13.32 6.03 14.31 8 15C9.97 14.31 11.37 13.32 12.29 12.1C13.24 10.84 14 9.00999 14 6.95999V3.48C11.87 3.32 9.71 2.52 8 1Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M8.00002 4V9' }],
    ['path', { d: 'M8.00002 10V12' }],
  ],
  send: [
    ['path', { d: 'M1 1L15 7.92L1 15L4 8L1 1Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M4 8H15', 'stroke-linejoin': 'round' }],
  ],
  server: [
    ['rect', { x: '1.5', y: '2', width: '13', height: '5', rx: '1' }],
    ['rect', { x: '1.5', y: '9', width: '13', height: '5', rx: '1' }],
    ['path', { d: 'M4.5 4.5H5' }],
    ['path', { d: 'M4.5 11.5H5' }],
  ],
  settings: [
    [
      'path',
      {
        d: 'M6.11048 1.72895C6.18048 1.30955 6.55049 1 6.97049 1H8.99048C9.42048 1 9.78047 1.30955 9.85047 1.72895L10.0205 2.72753C10.0705 3.01712 10.2605 3.25677 10.5205 3.40655C10.5805 3.43651 10.6305 3.46647 10.6905 3.50642C10.9405 3.6562 11.2505 3.70614 11.5305 3.60628L12.4805 3.25677C12.8805 3.10699 13.3305 3.25678 13.5505 3.63624L14.5605 5.38374C14.7705 5.75321 14.6905 6.22254 14.3605 6.49216L13.5805 7.13125C13.3505 7.32097 13.2405 7.61055 13.2505 7.90014V8.09986C13.2505 8.38945 13.3605 8.67903 13.5805 8.86875L14.3605 9.50784C14.6905 9.77746 14.7805 10.2468 14.5605 10.6163L13.5505 12.3638C13.3405 12.7332 12.8905 12.893 12.4905 12.7432L11.5405 12.3937C11.2605 12.2939 10.9605 12.3338 10.7005 12.4936C10.6405 12.5235 10.5905 12.5635 10.5305 12.5934C10.2705 12.7332 10.0805 12.9829 10.0305 13.2725L9.86048 14.271C9.79048 14.6904 9.42049 15 9.00049 15H6.98047C6.55047 15 6.19049 14.6904 6.12049 14.271L5.95047 13.2725C5.90047 12.9829 5.71047 12.7432 5.45047 12.5934C5.39047 12.5635 5.34049 12.5335 5.28049 12.4936C5.03049 12.3438 4.72049 12.2939 4.44049 12.3937L3.49048 12.7432C3.09048 12.893 2.64048 12.7432 2.43048 12.3638L1.42047 10.6163C1.21047 10.2468 1.29049 9.77746 1.62049 9.50784L2.40048 8.86875C2.63048 8.67903 2.74047 8.38945 2.73047 8.09986V7.90014C2.73047 7.60056 2.62048 7.32097 2.40048 7.13125L1.62049 6.49216C1.29049 6.22254 1.20047 5.75321 1.42047 5.38374L2.43048 3.63624C2.64048 3.26676 3.09049 3.10699 3.50049 3.25677L4.45047 3.60628C4.73047 3.70614 5.03047 3.66619 5.29047 3.50642C5.35047 3.47646 5.40048 3.43651 5.46048 3.40655C5.72048 3.26675 5.91048 3.0271 5.96048 2.72753L6.11048 1.72895Z',
        'stroke-linejoin': 'round',
      },
    ],
    [
      'path',
      {
        d: 'M10 8C10 9.1 9.1 10 8 10C6.9 10 6 9.1 6 8C6 6.9 6.9 6 8 6C9.1 6 10 6.9 10 8Z',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  share: [
    [
      'path',
      {
        d: 'M3.5 11C4.88071 11 6 9.88071 6 8.5C6 7.11929 4.88071 6 3.5 6C2.11929 6 1 7.11929 1 8.5C1 9.88071 2.11929 11 3.5 11Z',
      },
    ],
    [
      'path',
      {
        d: 'M12.5 6C13.8807 6 15 4.88071 15 3.5C15 2.11929 13.8807 1 12.5 1C11.1193 1 10 2.11929 10 3.5C10 4.88071 11.1193 6 12.5 6Z',
      },
    ],
    [
      'path',
      {
        d: 'M12.5 15C13.8807 15 15 13.8807 15 12.5C15 11.1193 13.8807 10 12.5 10C11.1193 10 10 11.1193 10 12.5C10 13.8807 11.1193 15 12.5 15Z',
      },
    ],
    ['path', { d: 'M10.3261 4.70035L5.67834 7.29273' }],
    ['path', { d: 'M10.2235 11.483L5.77487 9.52324' }],
  ],
  'side-bar': [
    ['rect', { x: '1', y: '3', width: '14', height: '10', rx: '1' }],
    ['path', { d: 'M6 3V13' }],
  ],
  'sign-out': [
    ['path', { d: 'M7 2H2V14H7', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M13.9792 8.01754C10.6572 8.01478 5.50101 8.01047 5.50101 8.01047M9.74243 12.2543L13.9851 8.01168L9.74243 3.76904',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  'slash-divider': [['path', { d: 'M10 2L6 14', 'stroke-linejoin': 'round' }]],
  sliders: [
    ['path', { d: 'M1 5H3' }],
    ['path', { d: 'M7 5H15' }],
    ['path', { d: 'M1 11H9' }],
    ['path', { d: 'M13 11H15' }],
    ['circle', { cx: '5', cy: '5', r: '2' }],
    ['circle', { cx: '11', cy: '11', r: '2' }],
  ],
  star: [
    [
      'path',
      {
        d: 'M8 1L10.16 5.37999L15 6.09L11.5 9.5L12.33 14.31L8 12.04L3.67 14.31L4.5 9.5L1 6.09L5.84 5.37999L8 1Z',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  'status-in-progress': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M9 7H7V9H9V7Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M6 7H4V9H6V7Z', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M12 7H10V9H12V7Z', fill: 'currentColor', stroke: 'none' }],
  ],
  'status-info': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M8 12V7' }],
    ['path', { d: 'M8 6V4' }],
  ],
  'status-negative': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M5.5 5.5L10.5 10.5' }],
    ['path', { d: 'M10.5 5.5L5.5 10.5' }],
  ],
  'status-not-started': [['circle', { cx: '8', cy: '8', r: '7' }]],
  'status-pending': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M8 4V9H4', 'stroke-linejoin': 'round' }],
  ],
  'status-positive': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M4.5 7.5L7 10L11 5', 'stroke-linejoin': 'round' }],
  ],
  'status-stopped': [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    ['path', { d: 'M5 8H11' }],
  ],
  'status-warning': [
    ['path', { d: 'M8 5V9', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 10L8 12', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M6.52 1.88L1.19 11.64C1.06 11.87 1 12.14 1 12.4C1 13.28 1.71 13.99 2.59 13.99H13.4C14.28 13.99 14.99 13.28 14.99 12.4C14.99 12.13 14.92 11.87 14.8 11.64L9.48 1.88C9.18 1.34 8.62 1 8 1C7.38 1 6.82 1.34 6.52 1.88Z',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  'subtract-minus': [['path', { d: 'M2 8H14', 'stroke-linejoin': 'round' }]],
  support: [
    ['circle', { cx: '8', cy: '8', r: '7' }],
    [
      'path',
      {
        d: 'M5.75 6.3376C5.87974 5.1596 6.56102 3.99933 8.12069 3.99927C9.59219 3.99927 10.5547 5.31104 10.1618 6.46707C9.94674 7.09982 9.24595 7.59877 8.77671 8.04542C8.16152 8.63099 8 9.19976 8 10',
      },
    ],
    ['path', { d: 'M8 12.01H8.01V12H8V12.01Z', fill: 'currentColor' }],
  ],
  'treeview-collapse': [
    ['path', { d: 'M14 2H2V14H14V2Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 8H5', pathLength: '1', 'stroke-dasharray': '1' }],
    ['path', { d: 'M8 8H11', pathLength: '1', 'stroke-dasharray': '1' }],
  ],
  'treeview-expand': [
    ['path', { d: 'M14 2H2V14H14V2Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 8V4.25', pathLength: '1', 'stroke-dasharray': '1', 'stroke-dashoffset': '0.2' }],
    ['path', { d: 'M8 8V11.75', pathLength: '1', 'stroke-dasharray': '1', 'stroke-dashoffset': '0.2' }],
    ['path', { d: 'M8 8H4.25', pathLength: '1', 'stroke-dasharray': '1', 'stroke-dashoffset': '0.2' }],
    ['path', { d: 'M8 8H11.75', pathLength: '1', 'stroke-dasharray': '1', 'stroke-dashoffset': '0.2' }],
  ],
  undo: [
    ['path', { d: 'M5 2L1 6L5 9.99998', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M1 6H10.5C12.99 6 15 8.00998 15 10.5C15 12.99 12.99 15 10.5 15H8',
        pathLength: '1',
        'stroke-linejoin': 'round',
      },
    ],
  ],
  unlocked: [
    [
      'path',
      {
        d: 'M11 7H3C2.44772 7 2 7.44772 2 8V14C2 14.5523 2.44772 15 3 15H11C11.5523 15 12 14.5523 12 14V8C12 7.44772 11.5523 7 11 7Z',
        'stroke-linejoin': 'round',
      },
    ],
    ['path', { d: 'M9 7V4C9 2.35 10.35 1 12 1C13.65 1 15 2.35 15 4', 'stroke-linejoin': 'round' }],
  ],
  upload: [
    ['path', { d: 'M1 1H15', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M13 10L8 5L3 10', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M8 6V15', 'stroke-linejoin': 'round' }],
  ],
  'user-profile': [
    ['path', { d: 'M8 7C9.66 7 11 5.66 11 4C11 2.34 9.66 1 8 1C6.34 1 5 2.34 5 4C5 5.66 6.34 7 8 7Z' }],
    [
      'path',
      { d: 'M2 16V13C2 11.34 3.34 10 5 10H11C12.66 10 14 11.34 14 13V16', 'stroke-linejoin': 'round' },
    ],
  ],
  'view-horizontal': [
    ['path', { d: 'M15 15V1L1 1V15H15Z', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M11.5 7H4.5C4.22386 7 4 7.22386 4 7.5V11.5C4 11.7761 4.22386 12 4.5 12H11.5C11.7761 12 12 11.7761 12 11.5V7.5C12 7.22386 11.7761 7 11.5 7Z',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  ],
  'view-vertical': [
    ['path', { d: 'M15 1H1V15H15V1Z', 'stroke-linejoin': 'round' }],
    [
      'path',
      {
        d: 'M11.5 4H7.5C7.22386 4 7 4.22386 7 4.5V11.5C7 11.7761 7.22386 12 7.5 12H11.5C11.7761 12 12 11.7761 12 11.5V4.5C12 4.22386 11.7761 4 11.5 4Z',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  ],
  waterfall: [
    ['path', { d: 'M1.5 3.5H8', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M4 8H12' }],
    ['path', { d: 'M8 12.5H14.5' }],
  ],
  'zoom-in': [
    ['circle', { cx: '7', cy: '7', r: '6' }],
    ['path', { d: 'M11 11L15 15' }],
    ['path', { d: 'M7 4V10' }],
    ['path', { d: 'M4 7L10 7.01' }],
  ],
  'zoom-out': [
    ['path', { d: 'M11 11L15 15' }],
    ['circle', { cx: '7', cy: '7', r: '6' }],
    ['path', { d: 'M4 7L10 7.01' }],
  ],
  'zoom-to-fit': [
    ['path', { d: 'M11 5H5V11H11V5Z', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 1H1V6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 1H15V6', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M6 15H1V10', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M10 15H15V10', 'stroke-linejoin': 'round' }],
  ],
} as const satisfies Record<string, ReadonlyArray<Shape>>;

export type IconName = keyof typeof ICONS;

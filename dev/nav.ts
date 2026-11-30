// Manoeuvre icon sheet: http://127.0.0.1:5173/dev/nav.html
import { maneuverIcon } from '../src/ui/navIcons';

const cases: [string, string, number, 'left' | 'right'][] = [
  ['turn', 'left', 0, 'right'], ['turn', 'right', 0, 'right'], ['turn', 'slight left', 0, 'right'], ['turn', 'slight right', 0, 'right'],
  ['turn', 'sharp left', 0, 'right'], ['turn', 'sharp right', 0, 'right'], ['turn', 'straight', 0, 'right'], ['turn', 'uturn', 0, 'right'],
  ['roundabout', 'right', 1, 'right'], ['roundabout', 'straight', 2, 'right'], ['roundabout', 'left', 3, 'right'], ['roundabout', 'slight right', 2, 'right'],
  ['roundabout', 'sharp left', 4, 'right'], ['roundabout', 'uturn', 5, 'right'], ['roundabout', 'left', 1, 'left'], ['roundabout', 'right', 3, 'left'],
  ['fork', 'slight left', 0, 'right'], ['fork', 'slight right', 0, 'right'], ['merge', 'slight left', 0, 'right'], ['merge', 'slight right', 0, 'right'],
  ['off ramp', 'slight right', 0, 'right'], ['on ramp', 'left', 0, 'right'], ['end of road', 'right', 0, 'right'], ['arrive', 'right', 0, 'right'],
  ['depart', 'right', 0, 'right'], ['new name', 'slight left', 0, 'right'], ['continue', 'uturn', 0, 'right'],
];
const g = document.getElementById('g')!;
for (const [t, m, e, s] of cases) {
  const c = document.createElement('div');
  c.className = 'c';
  c.innerHTML = `<div class="i">${maneuverIcon(t, m, e, s)}</div><div>${t} / ${m}${e ? ` / ${e}` : ''}${s === 'left' ? ' (LHT)' : ''}</div>`;
  g.append(c);
}
(window as unknown as { __ready: boolean }).__ready = true;

/* The collapsing floor: the fewest rows it takes a turn (`collapseRows`;
   half the rows behind the player when that is more), and how long it
   waits before it starts (`collapseDelay`), against a floor that holds. */
import { it } from 'vitest';
import { BASE_STATS } from '../app/game/stats';
import type { Variant } from './content';
import { runVariant, seeds, writeReport } from './experiment';

const { collapseRows, collapseDelay } = BASE_STATS;

const variant = (rows: number, delay: number): Variant => ({
  name: rows ? `at least ${rows} after ${delay} turn${delay === 1 ? '' : 's'}` : 'the floor holds',
  note: rows ? `At least ${rows} rows crack a turn, from turn ${delay + 1} on a floor.` : 'No collapse, as before.',
  stats: [{ stat: 'collapseRows', add: rows - collapseRows }, { stat: 'collapseDelay', add: delay - collapseDelay }],
});

it('how fast the floor should go', () => {
  const results = [[0, 1], [3, 1], [3, 3]]
    .map(([rows, delay]) => runVariant(variant(rows!, delay!), seeds()));
  const lines = results.map(({ variant: { name }, records }) => {
    const died = records.filter((run) => run.outcome === 'died');
    const fell = died.filter((run) => run.killedBy === 'collapse').length;
    const byFloor = [0, 1, 2, 3].map((floor) => died.filter((run) => run.killedBy === 'collapse' && run.floor === floor).length);
    return `| ${name} | ${died.length} | ${fell} | ${byFloor.join(' / ')} |`;
  });
  writeReport('collapse', 'The collapsing floor', 'How fast it should go.', results,
    ['## Falls', '', '| Variant | Deaths | By falling | By floor |', '|---|---|---|---|', ...lines].join('\n'));
});

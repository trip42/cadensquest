/* The floor collapsing behind the player: rows crack from its back edge,
   fall as the next turn begins, and take whatever is on them. */
import { afterEach, describe, expect, it } from 'vitest';
import { aurasAt, beginTurn, COLLAPSE, endPlayerPhase, enterFloor, GUARDIAN_WAKE_ROWS, LASTING_ROWS, movementRange, startOnFloor, tick } from '~/game/actions';
import { loadContent } from '~/game/content';
import { entityCell } from '~/game/entities/types';
import { CHUNK_ROWS, floorRows, gateRowOf } from '~/game/map/tiles';
import { allies, createGame, type Game, isCracked, makeEntity, player, resetUids, stat } from '~/game/state';
import { BASE_STATS } from '~/game/stats';
import { TALISMANS } from '~/game/talismans';
import { readContentFiles } from './setup';

afterEach(() => loadContent(readContentFiles()));

const { collapseRows: ROWS } = BASE_STATS;

/** A floor with nobody on it but the player, its first turn begun. */
function alone(floor = 0): Game {
  resetUids();
  const game = createGame(4242);
  if (floor) enterFloor(game, floor);
  beginTurn(game);
  game.state.entities = [player(game.state)];
  return game;
}

/** Stand the player on a row, on some footing. */
function standOn(game: Game, row: number): void {
  const self = player(game.state);
  self.row = row;
  self.col = footing(game, row);
}
const footing = (game: Game, row: number): number =>
  Array.from({ length: game.world.width }, (_, col) => col).find((col) => game.world.walkable(row, col))!;

/** Begin this many more turns, clearing away any enemies that turn up. */
function pass(game: Game, turns: number): void {
  for (let n = 0; n < turns; n += 1) {
    beginTurn(game);
    game.state.entities = game.state.entities.filter((entity) => entity.faction !== 'enemy');
  }
}

describe('the ground behind him', () => {
  it('has its first two rows cracked as he arrives on row 5, and they fall the turn after', () => {
    const game = alone();
    expect(player(game.state).row).toBe(5);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 2 });
    expect([0, 1, 2].map((row) => isCracked(game.state, row))).toEqual([true, true, false]);
    // Cracked is not gone: it can still be walked on this turn.
    expect(game.world.contains(0)).toBe(true);

    beginTurn(game);
    expect(game.world.contains(1)).toBe(false);
    expect(game.world.stackAt(1, 5)).toBe('');
    expect(game.world.contains(2)).toBe(true);
    // From then on, the least there is or half the rows behind him.
    expect(game.state.ground).toMatchObject({ edge: 2, cracked: ROWS });
    expect(isCracked(game.state, 2)).toBe(true);
    expect(game.state.cues.filter((item) => item.type === 'collapse')).toMatchObject([{ from: 0, to: 1 }]);
  });

  it('goes faster the further ahead he is: half the rows behind him, if that is more', () => {
    const game = alone();
    standOn(game, 22);
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: 2, cracked: 10 });
    // Standing still, it closes on him: half of what is left each turn, and
    // then the least there is.
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: 12, cracked: 5 });
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: 17, cracked: 2 });
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: 19, cracked: ROWS });
    // Never his own row, until the least there is reaches it.
    expect(isCracked(game.state, 22)).toBe(false);
  });

  it('cannot be walked back onto', () => {
    const game = alone();
    beginTurn(game);
    game.state.movement = 9;
    expect([...movementRange(game).values()].every(({ cell }) => cell.row >= ROWS)).toBe(true);
  });

  it('ends the run if he is on cracked ground as his turn begins', () => {
    const game = alone();
    const self = player(game.state);
    standOn(game, ROWS - 1);
    expect(self.dead).toBe(false);
    expect(game.state.phase).toBe('player');

    // Through the enemies' turn, as it happens in play.
    endPlayerPhase(game);
    for (let i = 0; i < 600 && game.state.phase === 'enemy'; i += 1) tick(game, 1 / 60);
    expect(game.state.phase).toBe('defeat');
    expect(self.hp).toBe(0);
    expect(game.state.lastHitBy).toBe(COLLAPSE);
    expect(game.state.events.find((event) => event.type === 'player_died')).toMatchObject({ killedBy: 'collapse' });
    expect(game.state.events.filter((event) => event.type === 'run_ended')).toHaveLength(1);
  });

  it('spares him a row further on', () => {
    const game = alone();
    standOn(game, ROWS);
    beginTurn(game);
    expect(player(game.state).dead).toBe(false);
    expect(game.state.phase).toBe('player');
  });

  it('takes whoever else is on it: an ally is lost, an enemy leaves nothing', () => {
    const game = alone();
    const { state } = game;
    standOn(game, 7);
    const bug = makeEntity('bug', 0, footing(game, 0));
    bug.reward = { kind: 'removal' };
    const friend = makeEntity('wolf', 1, footing(game, 1));
    friend.faction = 'ally';
    const safe = makeEntity('bug', ROWS, footing(game, ROWS));
    state.entities.push(bug, friend, safe);
    beginTurn(game);
    expect([bug.dead, friend.dead, safe.dead]).toEqual([true, true, false]);
    expect(allies(state)).toHaveLength(0);
    expect(state.coins).toBe(0);
    expect(state.pendingRewards).toEqual([]);
    expect(state.events.some((event) => event.type === 'enemy_killed')).toBe(false);
    expect(state.events.some((event) => event.type === 'ally_fell')).toBe(true);
  });

  it('takes its marks and its shops', () => {
    const game = alone();
    const { state } = game;
    standOn(game, 7);
    const mark = { effects: [], colour: '#e43b44', rounds: 9, ownerId: state.playerId, type: 'fire' };
    state.auras = { '1,4': [{ ...mark, id: 'a' }], '9,4': [{ ...mark, id: 'b' }] };
    state.shops = [{ floor: 0, row: 1, col: 4, items: [], visited: false }];
    beginTurn(game);
    expect(aurasAt(state, { row: 1, col: 4 })).toEqual([]);
    expect(aurasAt(state, { row: 9, col: 4 })).toHaveLength(1);
    expect(state.shops).toEqual([]);
  });

  it('lasts exactly as far back as the guardian wakes', () => {
    expect(LASTING_ROWS).toBe(GUARDIAN_WAKE_ROWS);
  });

  it('leaves the last nine rows of the floor for good, however long he stays', () => {
    expect(LASTING_ROWS).toBe(9);
    const game = alone();
    const { last } = floorRows(0);
    const kept = last - 8;
    // One row short of them: only that one cracks, though two would.
    game.state.ground = { edge: kept - 1, cracked: 0 };
    standOn(game, kept);
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: kept - 1, cracked: 1 });
    for (let turn = 0; turn < 12; turn += 1) {
      beginTurn(game);
      game.state.entities = [player(game.state)];
      expect(game.state.ground).toMatchObject({ edge: kept, cracked: 0 });
    }
    expect(game.state.phase).toBe('player');
    expect(game.world.contains(kept - 1)).toBe(false);
    expect(game.world.contains(kept)).toBe(true);
  });

  it('starts afresh on each floor', () => {
    const game = alone();
    standOn(game, 12);
    pass(game, 3);
    enterFloor(game, 1);
    beginTurn(game);
    const { first } = floorRows(1);
    expect(game.state.ground).toEqual({ edge: first, cracked: ROWS });
    expect(player(game.state).row).toBe(first + 5);
    expect(game.world.contains(first)).toBe(true);
  });

  it('a trial from a later chunk starts with the chunks before it gone', () => {
    const game = alone();
    startOnFloor(game, 1, 3);
    const start = floorRows(1).first + 2 * CHUNK_ROWS;
    expect(game.state.ground.edge).toBe(start);
    expect(game.world.contains(start - 1)).toBe(false);
    expect(player(game.state).row).toBeGreaterThanOrEqual(start);
  });

  it('is a stat: a talisman slows it, or stops it', () => {
    const game = alone();
    game.state.ground.cracked = 0;
    TALISMANS.test_root = { id: 'test_root', name: 'Root', text: '', icon: 'bag', modifiers: [{ stat: 'collapseRows', add: -ROWS }] };
    game.state.talismans.push('test_root');
    expect(stat(game.state, 'collapseRows')).toBe(0);
    standOn(game, 0);
    pass(game, 3);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 0 });
    expect(player(game.state).dead).toBe(false);
    // Off means off, however far ahead he is.
    standOn(game, 30);
    pass(game, 1);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 0 });
  });
});

describe('the way down is never lost with the ground', () => {
  /** On the first floor's last rows, its guardian and its gate in place. */
  function atTheEnd(): Game {
    resetUids();
    const game = createGame(90210);
    standOn(game, gateRowOf(0) - 1);
    beginTurn(game);
    const gate = game.state.gates.find((item) => item.final)!;
    game.state.entities = game.state.entities.filter((entity) => entity.faction !== 'enemy' || entity.id === gate.guardianId);
    game.state.ground = { edge: gateRowOf(0) - 8 - ROWS, cracked: ROWS };
    return game;
  }
  const portals = (game: Game) => Object.entries(game.state.auras).filter(([, layers]) => layers.some((layer) => layer.portal)).map(([key]) => key);

  it('opens at the guardian’s post when the guardian falls with the ground', () => {
    const game = atTheEnd();
    const gate = game.state.gates.find((item) => item.final)!;
    const guardian = game.state.entities.find((entity) => entity.id === gate.guardianId)!;
    expect(entityCell(guardian)).toEqual({ row: gate.row, col: gate.col });
    guardian.row = game.state.ground.edge;
    beginTurn(game);
    expect(guardian.dead).toBe(true);
    expect(portals(game)).toEqual([`${gate.row},${gate.col}`]);
  });

  it('opens there again when the tile it opened on falls', () => {
    const game = atTheEnd();
    const { state } = game;
    const gate = state.gates.find((item) => item.final)!;
    state.entities = [player(state)];
    state.auras = {
      [`${state.ground.edge},4`]: [{ id: 'p', effects: [], colour: '#ffffff', rounds: 0, ownerId: state.playerId, portal: 'down' }],
    };
    beginTurn(game);
    expect(portals(game)).toEqual([`${gate.row},${gate.col}`]);
  });
});

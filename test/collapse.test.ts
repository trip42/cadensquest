/* The floor collapsing behind the player: rows crack from its back edge,
   fall as the next turn begins, and take whatever is on them. */
import { afterEach, describe, expect, it } from 'vitest';
import { aurasAt, beginTurn, COLLAPSE, endPlayerPhase, enterFloor, LASTING_ROWS, movementRange, startOnFloor, tick } from '~/game/actions';
import { loadContent } from '~/game/content';
import { entityCell } from '~/game/entities/types';
import { CHUNK_ROWS, floorRows, gateRowOf } from '~/game/map/tiles';
import { allies, createGame, type Game, isCracked, makeEntity, player, resetUids, stat } from '~/game/state';
import { BASE_STATS } from '~/game/stats';
import { TALISMANS } from '~/game/talismans';
import { readContentFiles } from './setup';

afterEach(() => loadContent(readContentFiles()));

const { collapseRows: ROWS, collapseDelay: DELAY } = BASE_STATS;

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

/** Begin turns until this many have begun on the floor, clearing away any
 *  enemies that turn up. */
function until(game: Game, turns: number): void {
  while (game.state.ground.turns < turns) {
    beginTurn(game);
    game.state.entities = game.state.entities.filter((entity) => entity.faction !== 'enemy');
  }
}

describe('the ground behind him', () => {
  it('holds for a few turns, then cracks from the back edge, and falls the turn after', () => {
    const game = alone();
    standOn(game, 7);
    until(game, DELAY);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 0 });

    until(game, DELAY + 1);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: ROWS });
    expect([0, ROWS - 1, ROWS].map((row) => isCracked(game.state, row))).toEqual([true, true, false]);
    // Cracked is not gone: it can still be walked on this turn.
    expect(game.world.contains(0)).toBe(true);

    until(game, DELAY + 2);
    expect(game.world.contains(ROWS - 1)).toBe(false);
    expect(game.world.stackAt(ROWS - 1, 5)).toBe('');
    expect(game.world.contains(ROWS)).toBe(true);
    expect(isCracked(game.state, ROWS)).toBe(true);
    expect(game.state.cues.filter((item) => item.type === 'collapse')).toMatchObject([{ from: 0, to: ROWS - 1 }]);
  });

  it('goes faster the further ahead he is: half the rows behind him, if that is more', () => {
    const game = alone();
    standOn(game, 20);
    until(game, DELAY + 1);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 10 });
    // Standing still, it closes on him: half of 10, then the least there is.
    until(game, DELAY + 2);
    expect(game.state.ground).toMatchObject({ edge: 10, cracked: 5 });
    until(game, DELAY + 3);
    expect(game.state.ground).toMatchObject({ edge: 15, cracked: ROWS });
    // An odd count rounds down, and his own row is never in the half.
    expect(isCracked(game.state, 20)).toBe(false);
  });

  it('cannot be walked back onto', () => {
    const game = alone();
    standOn(game, 4);
    until(game, DELAY + 2);
    game.state.movement = 9;
    expect([...movementRange(game).values()].every(({ cell }) => cell.row >= ROWS)).toBe(true);
  });

  it('ends the run if he is on cracked ground as his turn begins', () => {
    const game = alone();
    const self = player(game.state);
    standOn(game, ROWS - 1);
    until(game, DELAY + 1);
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
    until(game, DELAY + 2);
    expect(player(game.state).dead).toBe(false);
    expect(game.state.phase).toBe('player');
  });

  it('takes whoever else is on it: an ally is lost, an enemy leaves nothing', () => {
    const game = alone();
    const { state } = game;
    standOn(game, 7);
    until(game, DELAY + 1);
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
    until(game, DELAY + 1);
    const mark = { effects: [], colour: '#e43b44', rounds: 9, ownerId: state.playerId, type: 'fire' };
    state.auras = { '1,4': [{ ...mark, id: 'a' }], '9,4': [{ ...mark, id: 'b' }] };
    state.shops = [{ floor: 0, row: 2, col: 4, items: [], visited: false }];
    beginTurn(game);
    expect(aurasAt(state, { row: 1, col: 4 })).toEqual([]);
    expect(aurasAt(state, { row: 9, col: 4 })).toHaveLength(1);
    expect(state.shops).toEqual([]);
  });

  it('leaves the last nine rows of the floor for good, however long he stays', () => {
    expect(LASTING_ROWS).toBe(9);
    const game = alone();
    const { last } = floorRows(0);
    const kept = last - 8;
    // Two rows short of them: only those two crack, though three would.
    game.state.ground = { edge: kept - 2, cracked: 0, turns: DELAY };
    standOn(game, kept);
    beginTurn(game);
    expect(game.state.ground).toMatchObject({ edge: kept - 2, cracked: 2 });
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
    until(game, DELAY + 2);
    enterFloor(game, 1);
    beginTurn(game);
    const { first } = floorRows(1);
    expect(game.state.ground).toEqual({ edge: first, cracked: 0, turns: 1 });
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
    TALISMANS.test_root = { id: 'test_root', name: 'Root', text: '', icon: 'bag', modifiers: [{ stat: 'collapseRows', add: -ROWS }] };
    game.state.talismans.push('test_root');
    expect(stat(game.state, 'collapseRows')).toBe(0);
    standOn(game, 0);
    until(game, DELAY + 4);
    expect(game.state.ground).toMatchObject({ edge: 0, cracked: 0 });
    expect(player(game.state).dead).toBe(false);
    // Off means off, however far ahead he is.
    standOn(game, 30);
    until(game, DELAY + 5);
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
    game.state.ground = { edge: gateRowOf(0) - 8 - ROWS, cracked: ROWS, turns: DELAY + 1 };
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

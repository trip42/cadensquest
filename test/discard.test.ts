/* Discard as an effect: cards out of the hand for no movement, chosen by the
   player or taken at random — and the rest of the card waiting on the
   choice. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  aurasAt, beginTurn, canPlay, discardAllForMovement, discardChosen, discardForMovement, endPlayerPhase, handText,
  movePlayerTo, playCard, tick,
} from '~/game/actions';
import { CARDS } from '~/game/cards/definitions';
import type { CardDefinition } from '~/game/cards/types';
import { type Content, loadContent, validateContent } from '~/game/content';
import { describeEffect, type Effect } from '~/game/effects';
import { entityCell } from '~/game/entities/types';
import { type Cell, reachable } from '~/game/map/navigation';
import { createGame, discardsDue, type Game, makeCard, makeEntity, player, resetUids } from '~/game/state';
import { TALISMANS } from '~/game/talismans';
import { joinText } from '~/game/text';
import { writeCardText } from '~/utils/contentText';
import { readContentFiles } from './setup';

afterEach(() => loadContent(readContentFiles()));

/** A quiet board and a hand of exactly these cards. */
function quiet(hand: string[] = ['strike', 'guard', 'strike', 'guard']): Game {
  resetUids();
  const game = createGame(4242);
  beginTurn(game);
  game.state.entities = [player(game.state)];
  game.state.gates = [];
  game.state.energy = 9;
  game.state.hand = hand.map(makeCard);
  return game;
}

function define(id: string, effects: Effect[], extra: Partial<CardDefinition> = {}): string {
  CARDS[id] = { id, name: id, rarity: 'rare', cost: 0, targeting: 'self', range: 0, text: '', effects, ...extra };
  return id;
}

function play(game: Game, cardId: string, target: Cell | null = null): boolean {
  const card = makeCard(cardId);
  game.state.hand.push(card);
  return playCard(game, card.uid, target);
}

const uids = (game: Game, ...at: number[]) => at.map((i) => game.state.hand[i]!.uid);
const beside = (game: Game, steps = 1): Cell =>
  [...reachable(game.world, entityCell(player(game.state)), steps).values()].find((entry) => entry.cost === steps)!.cell;

function nextTurn(game: Game): void {
  const { turn } = game.state;
  endPlayerPhase(game);
  for (let i = 0; i < 3000 && game.state.turn === turn; i += 1) tick(game, 1 / 60);
}

describe('a discard the player chooses', () => {
  it('draws first, then asks for exactly as many as it says, and takes only those', () => {
    const game = quiet();
    const { state } = game;
    play(game, define('sift_t', [{ kind: 'draw', amount: 2 }, { kind: 'discard', amount: 1 }]));
    expect(state.hand).toHaveLength(6);
    expect(discardsDue(state)).toBe(1);

    // Not none, not two, not a card he does not hold, not one card twice.
    expect(discardChosen(game, [])).toBe(false);
    expect(discardChosen(game, uids(game, 0, 1))).toBe(false);
    expect(discardChosen(game, ['nothing'])).toBe(false);
    expect(state.hand).toHaveLength(6);

    const steps = state.movement;
    const [uid] = uids(game, 5);
    expect(discardChosen(game, [uid!])).toBe(true);
    expect(state.hand).toHaveLength(5);
    expect(state.hand.some((card) => card.uid === uid)).toBe(false);
    expect(state.discardPile.some((card) => card.uid === uid)).toBe(true);
    expect(discardsDue(state)).toBe(0);
    // A price, not a trade: no steps for it.
    expect(state.movement).toBe(steps);
  });

  it('does not take the same card for two', () => {
    const game = quiet();
    play(game, define('two_t', [{ kind: 'discard', amount: 2 }]));
    const [uid] = uids(game, 0);
    expect(discardChosen(game, [uid!, uid!])).toBe(false);
    expect(discardChosen(game, uids(game, 0, 1))).toBe(true);
  });

  it('holds play until it is settled', () => {
    const game = quiet();
    const { state } = game;
    play(game, define('one_t', [{ kind: 'discard', amount: 1 }]));
    const uid = state.hand[0]!.uid;
    expect(canPlay(game, uid)).toBe(false);
    expect(discardForMovement(game, uid)).toBe(false);
    expect(discardAllForMovement(game)).toBe(0);
    expect(movePlayerTo(game, beside(game))).toBe(false);
    endPlayerPhase(game);
    expect(state.phase).toBe('player');
    discardChosen(game, [uid]);
    expect(canPlay(game, state.hand[0]!.uid)).toBe(true);
  });

  it('keeps the rest of the card waiting, and then it reads the smaller hand', () => {
    const game = quiet();
    const self = player(game.state);
    self.block = 0;
    play(game, define('wait_t', [{ kind: 'discard', amount: 2 }, { kind: 'block', amount: { of: 'hand' } }]));
    expect(self.block).toBe(0);
    discardChosen(game, uids(game, 0, 1));
    expect(self.block).toBe(2);
    expect(game.state.paused).toBeNull();
  });

  it('carries on at a target the card has moved', () => {
    const game = quiet();
    const far = beside(game, 3);
    const wolf = makeEntity('wolf', far.row, far.col);
    wolf.maxHp = wolf.hp = 30;
    game.state.entities.push(wolf);
    play(game, define('reel_t', [
      { kind: 'pull', amount: 3 }, { kind: 'discard', amount: 1 }, { kind: 'damage', amount: 5 },
    ], { targeting: 'enemy', range: 4 }), far);
    expect(entityCell(wolf)).not.toEqual(far);
    expect(wolf.hp).toBe(30);
    discardChosen(game, uids(game, 0));
    expect(wolf.hp).toBe(25);
  });

  it('asks again for each Discard, and each time an echoed card happens', () => {
    const game = quiet();
    play(game, define('echo_t', [{ kind: 'echo', amount: 1 }]));
    play(game, define('one_t', [{ kind: 'discard', amount: 1 }]));
    expect(discardsDue(game.state)).toBe(1);
    discardChosen(game, uids(game, 0));
    expect(discardsDue(game.state)).toBe(1);
    discardChosen(game, uids(game, 0));
    expect(discardsDue(game.state)).toBe(0);
    expect(game.state.hand).toHaveLength(2);
  });

  it('sets off cardPlayed once, after the choice', () => {
    const game = quiet();
    const self = player(game.state);
    self.block = 0;
    TALISMANS.test_played = { id: 'test_played', name: 'T', text: '', icon: 'bag', triggers: [{ on: 'cardPlayed', effects: [{ kind: 'block', amount: 1 }] }] };
    game.state.talismans.push('test_played');
    play(game, define('one_t', [{ kind: 'discard', amount: 1 }]));
    expect(self.block).toBe(0);
    discardChosen(game, uids(game, 0));
    expect(self.block).toBe(1);
  });

  it('never asks for more than he holds, nor anything of an empty hand', () => {
    const game = quiet(['strike', 'guard']);
    play(game, define('lots_t', [{ kind: 'discard', amount: 5 }, { kind: 'draw', amount: 2 }]));
    expect(discardsDue(game.state)).toBe(2);
    discardChosen(game, uids(game, 0, 1));
    // What is drawn afterwards is not owed.
    expect(game.state.hand).toHaveLength(2);
    expect(discardsDue(game.state)).toBe(0);

    const bare = quiet([]);
    play(bare, 'lots_t');
    expect(discardsDue(bare.state)).toBe(0);
    expect(bare.state.hand).toHaveLength(2);
  });

  it('is settled before a leap through a portal takes him down', () => {
    const game = quiet();
    const spot = beside(game, 2);
    game.state.auras[`${spot.row},${spot.col}`] = [{
      id: 'p', effects: [], colour: '#ffffff', rounds: 0, ownerId: game.state.playerId, portal: 'down',
    }];
    play(game, define('leap_t', [{ kind: 'step', amount: 0 }, { kind: 'discard', amount: 1 }], { targeting: 'cell', range: 3 }), spot);
    for (let i = 0; i < 200; i += 1) tick(game, 1 / 60);
    expect(game.state.floor).toBe(0);
    expect(discardChosen(game, uids(game, 0))).toBe(true);
    for (let i = 0; i < 200 && game.state.floor === 0; i += 1) tick(game, 1 / 60);
    expect(game.state.floor).toBe(1);
  });
});

describe('a discard at random', () => {
  it('goes at once, from the hand left after the card is played, and the card carries on', () => {
    const game = quiet();
    const { state } = game;
    const spot = beside(game);
    const wolf = makeEntity('wolf', spot.row, spot.col);
    wolf.maxHp = wolf.hp = 30;
    state.entities.push(wolf);
    const before = state.hand.map((card) => card.uid);
    play(game, define('wild_t', [
      { kind: 'damage', amount: 20 }, { kind: 'discard', amount: 1, random: true }, { kind: 'block', amount: 1 },
    ], { targeting: 'enemy', range: 1 }), spot);
    expect(wolf.hp).toBe(10);
    expect(state.hand).toHaveLength(3);
    expect(discardsDue(state)).toBe(0);
    expect(canPlay(game, state.hand[0]!.uid)).toBe(true);
    // The one that went was one he held, and the card itself went too.
    const gone = state.discardPile.map((card) => card.uid).filter((uid) => before.includes(uid));
    expect(gone).toHaveLength(1);
  });

  it('is the same for the same seed, and not always the same place in the hand', () => {
    const lost = (skip: number): number => {
      const game = quiet(['strike', 'strike', 'strike', 'strike', 'strike']);
      game.state.rng.s += skip * 7919;
      const before = game.state.hand.map((card) => card.uid);
      play(game, define('slip_t', [{ kind: 'discard', amount: 1, random: true }]));
      return before.findIndex((uid) => !game.state.hand.some((card) => card.uid === uid));
    };
    expect(lost(3)).toBe(lost(3));
    expect(new Set(Array.from({ length: 20 }, (_, i) => lost(i))).size).toBeGreaterThan(2);
  });

  it('takes the whole hand at most', () => {
    const game = quiet(['strike', 'guard']);
    play(game, define('all_t', [{ kind: 'discard', amount: 9, random: true }]));
    expect(game.state.hand).toHaveLength(0);
  });
});

describe('a discard from a Later, a tile and an enemy', () => {
  it('comes due as the round begins, after the hand is drawn', () => {
    const game = quiet();
    play(game, define('price_t', [{ kind: 'later', rounds: 1, effects: [{ kind: 'discard', amount: 2 }] }]));
    expect(discardsDue(game.state)).toBe(0);
    nextTurn(game);
    expect(game.state.hand).toHaveLength(5);
    expect(discardsDue(game.state)).toBe(2);
    discardChosen(game, uids(game, 0, 1));
    expect(game.state.hand).toHaveLength(3);
  });

  it('keeps "at random" on a marked tile and in a Later', () => {
    const game = quiet();
    play(game, define('gust_t', [
      { kind: 'aura', rounds: 2, type: 'spring', effects: [{ kind: 'discard', amount: 1, random: true }] },
      { kind: 'later', rounds: 1, effects: [{ kind: 'discard', amount: 1, random: true }] },
    ]));
    // Marked under him: it lands at once, and asks nothing.
    expect(game.state.hand).toHaveLength(3);
    expect(discardsDue(game.state)).toBe(0);
    expect(aurasAt(game.state, entityCell(player(game.state)))[0]!.effects).toEqual([{ kind: 'discard', amount: 1, random: true }]);
    expect(game.state.later[0]!.effects).toEqual([{ kind: 'discard', amount: 1, random: true }]);
  });

  it('does not leave a card waiting when a tile takes the cards he was choosing from', () => {
    const game = quiet(['strike']);
    const self = player(game.state);
    self.block = 0;
    play(game, define('wait_t', [{ kind: 'discard', amount: 1 }, { kind: 'block', amount: 4 }]));
    game.state.hand = [];
    tick(game, 1 / 60);
    expect(self.block).toBe(4);
  });
});

it('a Later keeps which aura its verb is about', () => {
  const game = quiet();
  const here = entityCell(player(game.state));
  game.state.auras[`${here.row},${here.col + 1}`] = [{ id: 'f', type: 'fire', effects: [], colour: '#e43b44', rounds: 4, ownerId: game.state.playerId }];
  play(game, define('ember_t', [{ kind: 'later', rounds: 1, effects: [{ kind: 'prolong', amount: 3, aura: 'fire' }] }]));
  nextTurn(game);
  expect(aurasAt(game.state, { row: here.row, col: here.col + 1 })[0]!.rounds).toBe(6);
});

describe('discard in words and in content', () => {
  it('reads plainly, chosen or at random', () => {
    expect(describeEffect({ kind: 'discard', amount: 2 })).toBe('discard 2');
    expect(describeEffect({ kind: 'discard', amount: 1, random: true })).toBe('discard 1 at random');
    expect(writeCardText([{ kind: 'draw', amount: 2 }, { kind: 'discard', amount: 1 }], 0, 'player', 'self'))
      .toBe('Draw 2 cards and discard a card.');
    expect(writeCardText([{ kind: 'damage', amount: 20 }, { kind: 'discard', amount: 1, random: true }], 1, 'player', 'enemy'))
      .toBe('Deal 20 damage to an adjacent enemy and discard a card at random.');
  });

  it('fills in its number', () => {
    const game = quiet();
    const id = define('sift_t', [{ kind: 'draw', amount: 2 }, { kind: 'discard', amount: 1 }], { text: 'Draw {1}, discard {2}.' });
    expect(joinText(handText(game.state, CARDS[id]!))).toBe('Draw 2, discard 1.');
  });

  const withCard = (effects: unknown[]) => {
    const raw = readContentFiles() as unknown as Content;
    raw.cards.push({ id: 'test_card', name: 'Test', enabled: true, rarity: 'rare', cost: 1, targeting: 'self', range: 0, text: 'x', effects } as never);
    return validateContent(raw as never).issues.filter((issue) => issue.id === 'test_card');
  };
  it('is accepted on a player card, and "at random" on nothing else', () => {
    expect(withCard([{ kind: 'discard', amount: 1, random: true }])).toEqual([]);
    expect(withCard([{ kind: 'draw', amount: 1, random: true }])).toMatchObject([{ level: 'error', field: 'effects[0].random' }]);
  });
});

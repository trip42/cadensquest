/* The turn loop.

       1. refresh — block clears, energy and movement reset, hand is drawn,
                    enemies telegraph an intent
       2. player  — play cards and move until energy and movement run out,
                    or the phase is ended
       3. enemy   — each enemy resolves the intent it drew
       4. repeat until the player falls or takes the way out of the last floor

   Every function here takes a Game and mutates its state. They are ordinary
   synchronous calls — no Vue, no DOM — so the whole loop can be driven from
   a test without a browser. `tick` is the one exception: it advances the
   clock, which is what lets movement and attacks play out visibly. */

import { cardDef, cardMovement, energySpent, minimumCost } from './cards/definitions';
import { intentDef } from './cards/intents';
import type { CardDefinition, CardInstance } from './cards/types';
import {
  amountOf, auraNameOf, type AmountValues, type AreaEffect, type BoonEffect, type Effect, EFFECT_INFO, AURAS_WITHIN, fixAmounts, isArea, isBoon,
  isLater, isSimple, isSummon, isAura, isTrail, readsPower, type TrailEffect,
  type LaterEffect,
  type SimpleEffect, type SummonEffect, type AuraEffect, type TileEffect, type TriggerPoint,
} from './effects';
import { GEM_SLOTS, gemDef, gemmedDef, gemMods } from './gems';
import { ENEMY_IDS, ENTITIES, entityDef, GUARDIAN_IDS } from './entities/definitions';
import {
  advanceAnimation,
  type Entity,
  entityCell,
  setAnimation,
} from './entities/types';
import { cue, type HitVia } from './cues';
import { CHUNK_ROWS } from './map/generate';
import {
  canEnter,
  type Cell,
  cellDistance,
  findPath,
  type MoveOptions,
  pathCost,
  reachable,
  sameCell,
} from './map/navigation';
import { chunkOfFloor, floorRows, LAYOUT, START_ROW, surfaceKind, ZONES } from './map/tiles';
import { chunkIndexForRow } from './map/world';
import { rollDrop } from './rewards';
import { describeModifier, resolveStat } from './stats';
import { record } from './telemetry';
import { createRng, hashSeed, nextFloat, nextInt, pick, shuffle } from './rng';
import { priceOf, rollStock, type Shop, SHOP_COLOUR } from './shop';
import { talismanDef, talismanEffects } from './talismans';
import { type ReactionKind, AURAS, auraType } from './auras';
import { liveText, NO_BONUSES, type TextPart } from './text';
import {
  arrivalOn,
  allies,
  discardsDue,
  type Boon,
  nextUid,
  enemies,
  entityAt,
  findCard,
  freshGround,
  type Game,
  type GameState,
  gemsOf,
  handCard,
  makeCard,
  makeEntity,
  note,
  player,
  type AuraLayer,
  type PausedCard,
  type QueuedAction,
  stat,
  syncStats,
  wholeDeck,
} from './state';

/** How fast a character walks, in cells per second. */
const WALK_SPEED = 3.2;
/** Chunks ahead of the player kept populated. */
const SPAWN_LOOKAHEAD = 2;

/* ------------------------------ triggers ------------------------------- */

/** Fire whatever the held talismans do at this point in the loop. `at`
 *  is where they aim, when the moment has a place: the tile an enemy fell
 *  on. Otherwise they have no target, and a mark lands under the player. */
function fire(game: Game, point: TriggerPoint, at: Cell | null = null): void {
  const self = player(game.state);
  for (const effect of talismanEffects(game.state.talismans, point)) {
    resolveEffect(game, effect, { actor: self, target: at, range: 0 });
  }
}

/* ------------------------------ queries -------------------------------- */

/** Anything still playing out on screen? The loop waits for this. */
export function isBusy(state: GameState): boolean {
  return state.entities.some((entity) => {
    if (entity.motion || entity.path.length) return true;
    const state = entity.anim.state;
    const transient = state === 'attack' || state === 'ranged' || state === 'hurt' || state === 'die';
    return transient && !entity.anim.done;
  });
}

/** Cells a character may not enter because someone is standing there. */
export const occupied = (state: GameState, ignore?: Entity) =>
  (row: number, col: number): boolean => {
    const other = entityAt(state, row, col);
    return !!other && other !== ignore;
  };

/* How the player moves: plain pathfinding, every step one movement, round
   anything standing in the way. Stepping away from an enemy used to cost
   extra (zone of control); players could not see it, discarded a card for
   a step and then could not take it, so it is gone.

   There is no gate to guard: a floor ends at its guardian's row, and the
   rows beyond do not exist until the way down is taken. */
export function playerMoveOptions(game: Game): MoveOptions {
  const { state } = game;
  return { blocked: occupied(state, player(state)) };
}

/** Where the player could walk with the movement left this turn. */
export function movementRange(game: Game): Map<string, { cell: Cell; cost: number }> {
  const { state, world } = game;
  return reachable(world, entityCell(player(state)), state.movement, playerMoveOptions(game));
}

export function canPlay(game: Game, uid: string): boolean {
  const card = handCard(game.state, uid);
  if (!card || game.state.phase !== 'player' || holding(game.state)) return false;
  return minimumCost(gemmedDef(cardDef(card.defId), card)) <= game.state.energy;
}

/** Is this a legal target for that card? Drives the drag-onto-the-map UI. */
export function isValidTarget(game: Game, uid: string, cell: Cell): boolean {
  const card = handCard(game.state, uid);
  if (!card) return false;
  const def = cardDef(card.defId);
  const self = player(game.state);
  const distance = cellDistance(entityCell(self), cell);

  if (def.targeting === 'self' || def.targeting === 'none') return false;
  if (distance > def.range) return false;
  if (def.targeting === 'enemy') {
    const target = entityAt(game.state, cell.row, cell.col);
    // A card that opens with Tame only lights up enemies it can turn.
    return !!target && target.faction === 'enemy' && !target.dead && canTame(game, def, target);
  }
  if (def.targeting === 'ally') {
    const target = entityAt(game.state, cell.row, cell.col);
    return !!target && target.faction === 'ally' && !target.dead;
  }
  if (!game.world.walkable(cell.row, cell.col)) return false;
  // A leap needs somewhere to land. A card that only marks the tile can go
  // anywhere walkable — under an enemy too.
  const leaps = def.effects.some((effect) => effect.kind === 'step');
  return !leaps || !entityAt(game.state, cell.row, cell.col);
}

/* ------------------------------ cards ---------------------------------- */

function drawOne(state: GameState): void {
  if (!state.drawPile.length) {
    if (!state.discardPile.length) return;
    state.drawPile = shuffle(state.rng, state.discardPile);
    state.discardPile = [];
    note(state, 'Reshuffled the discard pile.');
  }
  const card = state.drawPile.pop();
  if (card) state.hand.push(card);
}

export function drawCards(state: GameState, count: number): void {
  for (let i = 0; i < count; i += 1) drawOne(state);
}

/* ------------------------------ discarding ------------------------------ */

/* Discard, as an effect: cards out of the player's hand for no movement —
   a price, or a way to sift a hand. At random they go at once. Otherwise he
   chooses: what he owes waits in `mustDiscard` and play holds until
   `discardChosen` settles it. Never more than he holds at that moment, so
   nothing is owed from cards drawn later. Owed outside his own phase, it
   comes up as his next one begins. */
function makeDiscard(state: GameState, count: number, random = false): void {
  if (count <= 0 || !state.hand.length) return;
  if (!random) {
    state.mustDiscard = Math.min(state.mustDiscard + count, state.hand.length);
    return;
  }
  const gone: CardInstance[] = [];
  const left = [...state.hand];
  while (gone.length < count && left.length) gone.push(...left.splice(nextInt(state.rng, left.length), 1));
  loseCards(state, gone, 'chance');
}

/** These cards leave the hand for the discard pile, made to by an effect. */
function loseCards(state: GameState, cards: readonly CardInstance[], by: 'choice' | 'chance'): void {
  state.hand = state.hand.filter((card) => !cards.includes(card));
  state.discardPile.push(...cards);
  state.mustDiscard = discardsDue(state);
  for (const card of cards) {
    const def = cardDef(card.defId);
    record(state, { type: 'card_discarded', card: def.id, rarity: def.rarity, movement: 0, bulk: false, by });
  }
  const names = cards.map((card) => cardDef(card.defId).name).join(', ');
  note(state, by === 'chance' ? `Lost at random: ${names}.` : `Discarded ${names}.`);
  cue(state, { type: 'discard', count: cards.length });
}

/** The player's choice of what to discard: exactly as many as he owes. The
 *  card that asked for it then carries on. */
export function discardChosen(game: Game, uids: readonly string[]): boolean {
  const { state } = game;
  const due = discardsDue(state);
  const cards = state.hand.filter((card) => uids.includes(card.uid));
  if (state.phase !== 'player' || !due || uids.length !== due || cards.length !== due) return false;
  state.mustDiscard = 0;
  loseCards(state, cards, 'choice');
  resumeCard(game);
  return true;
}

/** How a blow arrived, and from whom — credited with a kill, and cued so
 *  the screen can show where it came from. */
interface Blow {
  source?: Entity;
  via: HitVia;
  /** Thrown or cast from further than the next tile. */
  ranged?: boolean;
}

function dealDamage(game: Game, target: Entity, amount: number, blow: Blow): void {
  const { state } = game;
  const { source } = blow;
  // Hitting a sleeping guardian wakes it.
  wakeGuardian(game, target);
  if (source && target.id === state.playerId) state.lastHitBy = source.defId;
  const absorbed = Math.min(target.block, amount);
  target.block -= absorbed;
  const through = amount - absorbed;
  target.hp -= through;
  note(state, `${entityDef(target.defId).name} takes ${through} (${absorbed} blocked).`);
  cue(state, {
    type: 'hit',
    target: target.id,
    side: target.faction,
    cell: entityCell(target),
    amount: through,
    blocked: absorbed,
    fatal: target.hp <= 0,
    via: blow.via,
    ...(source ? { by: source.id, from: entityCell(source) } : {}),
    ...(blow.ranged ? { ranged: true } : {}),
  });

  if (target.hp <= 0) {
    target.hp = 0;
    target.dead = true;
    setAnimation(target, 'die');
    note(state, `${entityDef(target.defId).name} falls.`);
    cue(state, {
      type: 'fall',
      target: target.id,
      side: target.faction,
      cell: entityCell(target),
      guardian: !!entityDef(target.defId).guardian,
      faded: false,
    });
    if (target.faction === 'ally') record(state, { type: 'ally_fell', ally: target.defId, row: target.row });
    if (target.faction === 'enemy') {
      record(state, {
        type: 'enemy_killed',
        enemy: target.defId,
        guardian: !!entityDef(target.defId).guardian,
        row: target.row,
        by: source?.defId,
        ...(target.summonedBy ? { summoned: true } : {}),
        ...(!target.summonedBy && entityDef(target.defId).coins ? { coins: entityDef(target.defId).coins } : {}),
      });
      // What it was carrying was decided when it spawned.
      if (target.reward) state.pendingRewards.push(target.reward);
      // Its coins, straight into the purse. A summoned one carries none.
      const coins = target.summonedBy ? 0 : entityDef(target.defId).coins ?? 0;
      if (coins > 0) {
        state.coins += coins;
        cue(state, { type: 'coins', amount: coins, cell: entityCell(target) });
      }
      // A floor's guardian falling opens the way off the floor, where it fell.
      // Only the guardian of a floor's last chunk holds the way down; a
      // sub-boss's fall opens nothing.
      if (state.gates.some((gate) => gate.guardianId === target.id && gate.final)) openPortal(game, entityCell(target));
      fire(game, 'enemyDefeated', entityCell(target));
    }
    // Its last act: a Slime splits, a bomb goes off — whichever side it is on.
    const last = entityDef(target.defId).onDeath;
    if (last?.length) {
      const values = amountValues(state, target);
      landOn(game, target, last.map((effect) => fixAmounts(effect, values)), true);
    }
  } else {
    setAnimation(target, 'hurt');
  }
  strikeBack(game, target, blow);
}

/* Thorns: a blow or burst from a creature standing next to it is struck
   back, once per hit — whether or not block took it, and even if this hit
   was its last. Tiles, knockback and Laters have no attacker at hand, and
   thorns never set off thorns, so two thorned creatures cannot trade hits
   for ever. A fixed amount: no power, no bonuses. */
function strikeBack(game: Game, target: Entity, blow: Blow): void {
  const { source } = blow;
  if (target.thorns <= 0 || !source || source === target || source.dead) return;
  if (blow.via !== 'blow' && blow.via !== 'burst') return;
  if (cellDistance(entityCell(source), entityCell(target)) > 1) return;
  noteNear(game.state, target, `${entityDef(source.defId).name} is pricked by thorns.`);
  dealDamage(game, source, target.thorns, { source: target, via: 'thorns' });
}

/** High ground: a blow from above hits harder, `highGround` for each layer
 *  the attacker stands over its target. The player's stat can be raised by
 *  talismans; everyone else uses the base value. Off (0) unless set. */
function highGroundBonus(game: Game, actor: Entity, victim: Entity): number {
  const { state, world } = game;
  const above = world.heightAt(actor.row, actor.col) - world.heightAt(victim.row, victim.col);
  if (above <= 0) return 0;
  const perLayer = actor.id === state.playerId ? stat(state, 'highGround') : resolveStat('highGround', []);
  return above * perLayer;
}

/* Gains, cued only when something was actually gained — a heal at full
   health shows nothing. */
function gainBlock(state: GameState, entity: Entity, amount: number): void {
  if (amount <= 0) return;
  entity.block += amount;
  cue(state, { type: 'gain', target: entity.id, side: entity.faction, cell: entityCell(entity), stat: 'block', amount });
}

function gainThorns(state: GameState, entity: Entity, amount: number): void {
  if (amount <= 0) return;
  entity.thorns += amount;
  cue(state, { type: 'gain', target: entity.id, side: entity.faction, cell: entityCell(entity), stat: 'thorns', amount });
}

function heal(state: GameState, entity: Entity, amount: number): void {
  const gained = Math.max(0, Math.min(entity.maxHp, entity.hp + amount) - entity.hp);
  if (!gained) return;
  entity.hp += gained;
  cue(state, { type: 'gain', target: entity.id, side: entity.faction, cell: entityCell(entity), stat: 'heal', amount: gained });
}

function gainPower(state: GameState, entity: Entity, amount: number): void {
  if (amount <= 0) return;
  entity.power += amount;
  cue(state, { type: 'gain', target: entity.id, side: entity.faction, cell: entityCell(entity), stat: 'power', amount });
}

/** Power lost, down to 0 — cued as a negative gain. */
function losePower(state: GameState, entity: Entity, amount: number): void {
  const lost = Math.min(entity.power, Math.max(0, amount));
  if (!lost) return;
  entity.power -= lost;
  cue(state, { type: 'gain', target: entity.id, side: entity.faction, cell: entityCell(entity), stat: 'power', amount: -lost });
}

/* ------------------------------ later ----------------------------------- */

/* A Later: its effects wait, with their amounts fixed now from the actor,
   and land on the actor as the round `rounds` from now begins — as if it
   played them on itself then. 0 rounds lands at once. */
function schedule(game: Game, effect: LaterEffect, play: Play): void {
  const { actor } = play;
  const values = amountValues(game.state, actor, play.x);
  const fixed = fixAmounts(effect, values) as LaterEffect;
  scheduleOn(game, actor, fixed.rounds as number, fixed.effects);
}

/** Effects, every amount fixed, to land on `actor` in `rounds` rounds — at
 *  once for 0. */
function scheduleOn(game: Game, actor: Entity, rounds: number, effects: Effect[]): void {
  const { state } = game;
  if (rounds <= 0) {
    landOn(game, actor, effects);
    return;
  }
  state.later.push({ id: nextUid('later'), actorId: actor.id, due: state.turn + rounds, effects });
  state.later.sort((a, b) => a.due - b.due);
}

/* What a Later does as it lands, as if its maker played it on itself,
   aiming at nothing. A verb that can happen on a tile lands on the maker
   (damage hurts it: a price paid later). Anything else is played as an
   effect of a card with no target and no reach: a summon stands beside it,
   a mark goes under it, a burst goes off around it; a boon, a trail, a
   rekindle or a flare need no aim; and a Later inside is scheduled from
   now. Its amounts were fixed when it was played.

   It is also what a creature's `onDeath` goes through, `dying`, as it
   falls: the same rules, from the tile it fell on — a summon beside the
   body, a burst around it, a mark under it — with nothing left to land on
   the creature itself. */
function landOn(game: Game, actor: Entity, effects: readonly Effect[], dying = false): void {
  for (const effect of effects) {
    if (actor.dead && !dying) return;
    if (isSimple(effect) && EFFECT_INFO[effect.kind].tile) {
      if (dying) continue;
      // Fixed when played, so already a number.
      applyTo(game, actor, [{ ...effect, amount: effect.amount as number }], 'later', actor);
      continue;
    }
    const underfoot = isAura(effect) || isArea(effect);
    resolveEffect(game, effect, { actor, target: underfoot ? entityCell(actor) : null, range: 0 });
  }
}

/** As a round begins: land whatever is due, on whoever is still standing to
 *  take it. A creature that has fallen takes its promises with it. */
function landLater(game: Game): void {
  const { state } = game;
  const due = state.later.filter((entry) => entry.due <= state.turn);
  if (!due.length) return;
  state.later = state.later.filter((entry) => entry.due > state.turn);
  for (const entry of due) {
    const actor = state.entities.find((entity) => entity.id === entry.actorId && !entity.dead);
    if (actor) landOn(game, actor, entry.effects);
  }
}

/* ------------------------------ boons ----------------------------------- */

/* A boon: one of the player's stats raised for a few rounds, amounts fixed
   now. It is a modifier in `modifiersOf` for as long as it lasts, so
   everything that reads `stat()` sees it. The player's only. */
function grantBoon(game: Game, effect: BoonEffect, play: Play): void {
  const { state } = game;
  if (play.actor.id !== state.playerId) return;
  const values = amountValues(state, play.actor, play.x);
  const rounds = amountOf(effect.rounds, values);
  if (rounds <= 0) return;
  const boon: Boon = { id: nextUid('boon'), stat: effect.stat, rounds };
  if (effect.aura) boon.aura = effect.aura;
  if (effect.add !== undefined) boon.add = amountOf(effect.add, values);
  if (effect.mul !== undefined) boon.mul = effect.mul;
  state.boons.push(boon);
  syncStats(state);
  note(state, `For ${rounds} round${rounds === 1 ? '' : 's'}: ${describeModifier(boon)}.`);
}

/** A new round, before anything reads a stat: every boon loses one, and
 *  those with none left are gone. "For 2 rounds" is this one and the next. */
function ageBoons(state: GameState): void {
  if (!state.boons.length) return;
  for (const boon of state.boons) boon.rounds -= 1;
  const left = state.boons.filter((boon) => boon.rounds > 0);
  if (left.length === state.boons.length) return;
  state.boons = left;
  syncStats(state);
}

/* ------------------------------ trails ---------------------------------- */

/* A trail: for a few rounds, every tile the actor leaves gets the mark,
   its amounts fixed now. Either side can lay one. */
function startTrail(game: Game, effect: TrailEffect, play: Play): void {
  const { state } = game;
  const values = amountValues(state, play.actor, play.x);
  const rounds = amountOf(effect.rounds, values);
  if (rounds <= 0) return;
  const fix = (list: AuraEffect['effects']) => list.map((tile) => {
    const amount = amountOf(tile.amount, values);
    return { ...tile, amount: tile.kind === 'damage' ? scaled(amount, play.damageMul) : amount };
  });
  const { radius: _, ...mark } = effect.mark;
  state.trails.push({
    id: nextUid('trail'),
    actorId: play.actor.id,
    rounds,
    mark: {
      ...mark,
      rounds: amountOf(mark.rounds, values),
      effects: fix(mark.effects),
      ...(mark.enter ? { enter: fix(mark.enter) } : {}),
      ...(mark.exit ? { exit: fix(mark.exit) } : {}),
    },
  });
  noteNear(state, play.actor, `${entityDef(play.actor.defId).name} leaves a trail.`);
}

/** A creature has just left `from`: its trails mark it. */
function layTrail(game: Game, entity: Entity, from: Cell): void {
  const { state } = game;
  if (entity.dead) return;
  for (const trail of state.trails) {
    if (trail.actorId !== entity.id) continue;
    markTile(game, trail.mark, { actor: entity, target: from, range: Infinity });
  }
}

/** A new round: every trail loses one, and those with none left end. */
function ageTrails(state: GameState): void {
  for (const trail of state.trails) trail.rounds -= 1;
  state.trails = state.trails.filter((trail) => trail.rounds > 0);
}

/** Who is playing an effect, at what, and with how much reach. */
interface Play {
  actor: Entity;
  /** The cell aimed at — the player's pick for a targeted card; for an
   *  enemy, wherever the player is standing when the effect resolves. */
  target: Cell | null;
  /** The card's reach, which `advance` closes to and `damage` needs. */
  range: number;
  /** The energy an X card spent — what `{ "of": "x" }` reads. 0 for
   *  anything else. */
  x?: number;
  /** Whom an enemy or ally walks toward: its foe, or for an ally with
   *  nobody to fight, the player it follows. */
  goal?: Entity | null;
  /** What the card's gems multiply its damage and its block by (Ruby,
   *  Diamond). 1 when left out. */
  damageMul?: number;
  blockMul?: number;
}

/** A card's damage, and its block, as its gems multiply them: rounded down,
 *  bonuses included. */
export const scaled = (n: number, mul = 1): number => (mul === 1 ? n : Math.floor(n * mul + 1e-9));

/** What a scaled amount can be worked out from, for this actor, right now.
 *  An enemy has no energy or hand, so those read as zero for it. */
export function amountValues(state: GameState, actor: Entity, x = 0): AmountValues {
  const isPlayer = actor.id === state.playerId;
  return {
    x,
    block: actor.block,
    health: actor.hp,
    missingHealth: Math.max(0, actor.maxHp - actor.hp),
    power: actor.power,
    energy: isPlayer ? state.energy : 0,
    hand: isPlayer ? state.hand.length : 0,
    auras: aurasNear(state, entityCell(actor)),
    allies: isPlayer ? allies(state).length : 0,
    moved: isPlayer ? state.moved : 0,
  };
}

/** For each aura type, its tiles within `AURAS_WITHIN` steps, whoever
 *  laid them: a tile with two marks of one type counts once. */
function aurasNear(state: GameState, here: Cell): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, layers] of Object.entries(state.auras)) {
    const [row, col] = key.split(',').map(Number);
    if (cellDistance({ row: row!, col: col! }, here) > AURAS_WITHIN) continue;
    for (const type of new Set(layers.map((layer) => layer.type))) {
      if (type) counts[type] = (counts[type] ?? 0) + 1;
    }
  }
  return counts;
}

/** The player's values as a card's effects will read them: after paying
 *  for it and taking it out of the hand, with X what it would spend. */
export function playValues(state: GameState, def: CardDefinition): AmountValues {
  const values = amountValues(state, player(state));
  const spent = energySpent(def, state.energy);
  return { ...values, energy: values.energy - spent, hand: values.hand - 1, x: spent };
}

/** A card in hand: its rules text with every number as playing it now
 *  would make it — power and the stat bonuses included, as `resolveEffect`
 *  adds them. */
export const handText = (state: GameState, def: CardDefinition, card?: CardInstance): TextPart[] =>
  liveText(def.text, def.effects, playValues(state, card ? gemmedDef(def, card) : def), {
    damage: stat(state, 'damageBonus'),
    block: stat(state, 'blockBonus'),
    ...(card ? { damageMul: gemMods(card).damage, blockMul: gemMods(card).block } : {}),
  });

/** An enemy's or ally's telegraphed card, as it would come out now. Its
 *  block falls as it starts to act, so "its block" reads from 0, as
 *  resolving the card will. */
export const intentText = (state: GameState, actor: Entity, def: CardDefinition): TextPart[] =>
  liveText(def.text, def.effects, { ...amountValues(state, actor), block: 0 }, NO_BONUSES, 'its');

/* ------------------------------ sides ----------------------------------- */

/* Two sides: the player with his allies, and the enemies. An ally is an
   enemy that changed sides — tamed, or later summoned — and plays its own
   deck against the other side, as the enemies play theirs against him. */

const onPlayersSide = (entity: Entity) => entity.faction !== 'enemy';
export const sameSide = (a: Entity, b: Entity): boolean => onPlayersSide(a) === onPlayersSide(b);

/** How far an ally looks for a fight before heading back to the player —
 *  and how near a creature must be to the player for what it does to be
 *  worth a line in the log. */
const ENGAGE_RADIUS = 8;

/* A line in the log about what an enemy or ally did — only when it is near
   enough to matter. Enemies far up the map still take their turns, and
   every one of them bracing or failing to reach, turn after turn, buried
   the lines about the fight actually in front of the player. Anything that
   lands a blow is logged regardless, by dealDamage. */
function noteNear(state: GameState, actor: Entity, line: string): void {
  if (actor.id !== state.playerId && cellDistance(entityCell(actor), entityCell(player(state))) > ENGAGE_RADIUS) return;
  note(state, line);
}

/** Whom an enemy or ally acts against this moment: the nearest living one
 *  on the other side. Enemies choose between the player and his allies — a
 *  pet draws attacks away from him. Allies only take on enemies within
 *  ENGAGE_RADIUS, and otherwise have no foe. Ties go to the player, then to
 *  whoever came first, so it is the same every time. */
export function nearestFoe(state: GameState, actor: Entity): Entity | null {
  const here = entityCell(actor);
  const candidates = onPlayersSide(actor)
    ? enemies(state).filter((foe) => cellDistance(entityCell(foe), here) <= ENGAGE_RADIUS)
    : [player(state), ...allies(state)].filter((foe) => !foe.dead);
  let best: Entity | null = null;
  let bestDistance = Infinity;
  for (const foe of candidates) {
    const distance = cellDistance(entityCell(foe), here);
    if (distance < bestDistance) {
      best = foe;
      bestDistance = distance;
    }
  }
  return best;
}

/** Can this card, opening with Tame, turn that enemy? Its health must be at
 *  most the Tame's amount, it must not be a guardian, and there must be room
 *  for another ally. */
function canTame(game: Game, def: CardDefinition, target: Entity): boolean {
  const { state } = game;
  const first = def.effects[0];
  if (first?.kind !== 'tame') return true;
  const threshold = amountOf(first.amount, amountValues(state, player(state), energySpent(def, state.energy)));
  return target.hp <= threshold
    && !entityDef(target.defId).guardian
    && allies(state).length < stat(state, 'maxAllies');
}

/* ------------------------------ summoning ------------------------------- */

/** How many summons one enemy can keep alive at once, so a spider calling
 *  its brood every turn cannot fill the map. The player's side is limited
 *  by the maxAllies stat instead, shared with tamed creatures. */
const MAX_SUMMONS_PER_ENEMY = 2;

/* Where a summon stands: the tile the card targets, if it is free to stand
   on, or else the nearest free tile to its summoner. */
function summonSpot(game: Game, actor: Entity, target: Cell | null): Cell | null {
  const { state, world } = game;
  const free = (cell: Cell) => world.walkable(cell.row, cell.col) && !entityAt(state, cell.row, cell.col);
  if (target && free(target)) return target;
  return [...reachable(world, entityCell(actor), 3).values()]
    .filter((entry) => entry.cost >= 1 && free(entry.cell))
    .sort((a, b) => a.cost - b.cost || a.cell.row - b.cell.row || a.cell.col - b.cell.col)[0]?.cell ?? null;
}

/* Bring a creature into play on the actor's side, with the effect's amount
   as its health. It gives nothing when it falls, and draws a card at once
   so its intent shows — it acts in the next enemy phase. */
function summon(game: Game, effect: SummonEffect, play: Play): void {
  const { state } = game;
  const { actor } = play;
  const def = ENTITIES[effect.entity];
  if (!def || def.faction !== 'enemy' || def.guardian) return;
  const side = onPlayersSide(actor) ? 'ally' : 'enemy';

  if (side === 'ally' && allies(state).length >= stat(state, 'maxAllies')) {
    noteNear(state, actor, 'No room for another ally.');
    return;
  }
  if (side === 'enemy' && state.entities.filter((item) => !item.dead && item.summonedBy === actor.id).length >= MAX_SUMMONS_PER_ENEMY) {
    return;
  }

  const values = amountValues(state, actor, play.x);
  const health = amountOf(effect.amount, values);
  const rounds = effect.rounds === undefined ? null : amountOf(effect.rounds, values);
  if (health <= 0 || (rounds !== null && rounds <= 0)) return;

  const cell = summonSpot(game, actor, play.target);
  if (!cell) {
    noteNear(state, actor, `No room to summon a ${def.name}.`);
    return;
  }

  const creature = makeEntity(def.id, cell.row, cell.col);
  creature.faction = side;
  creature.maxHp = creature.hp = health;
  creature.summonedBy = actor.id;
  creature.expires = rounds;
  creature.facing = actor.facing;
  creature.reward = null;
  // Called into a fight: it begins at once.
  creature.engaged = true;
  state.entities.push(creature);
  cue(state, { type: 'summon', target: creature.id, side, cell });

  const cardId = drawIntent(state, creature);
  creature.intent = cardId ? { cardId, label: intentDef(cardId).name } : null;
  record(state, { type: 'summoned', entity: def.id, side, health });
  noteNear(state, actor, `${entityDef(actor.defId).name} summons a ${def.name}.`);
}

/* Release: the player sends an ally away — to make room for another, or
   because it cannot keep up. It goes as a summon fades: gone at once,
   nothing left behind, and a place among the allies free again. Only in
   his own phase, like anything else he decides. */
export function releaseAlly(game: Game, id: string): boolean {
  const { state } = game;
  if (state.phase !== 'player' || holding(state)) return false;
  const ally = state.entities.find((entity) => entity.id === id && entity.faction === 'ally' && !entity.dead);
  if (!ally) return false;
  ally.hp = 0;
  ally.dead = true;
  ally.intent = null;
  setAnimation(ally, 'die');
  cue(state, { type: 'fall', target: ally.id, side: 'ally', cell: entityCell(ally), guardian: false, faded: true });
  record(state, {
    type: 'ally_released',
    ally: ally.defId,
    distance: cellDistance(entityCell(ally), entityCell(player(state))),
    summoned: !!ally.summonedBy,
  });
  note(state, `The ${entityDef(ally.defId).name} goes its own way.`);
  return true;
}

/** A new round: summons with a lifetime count down, and fade at the end of
 *  it — gone, with nothing left behind. */
function ageSummons(state: GameState): void {
  for (const creature of state.entities) {
    if (creature.dead || creature.expires === null) continue;
    creature.expires -= 1;
    if (creature.expires > 0) continue;
    creature.hp = 0;
    creature.dead = true;
    setAnimation(creature, 'die');
    cue(state, { type: 'fall', target: creature.id, side: creature.faction, cell: entityCell(creature), guardian: false, faded: true });
    record(state, { type: 'summon_faded', entity: creature.defId, side: creature.faction === 'enemy' ? 'enemy' : 'ally' });
    noteNear(state, creature, `The summoned ${entityDef(creature.defId).name} fades.`);
  }
}

/* ------------------------------ auras ----------------------------------- */

export const auraKey = (cell: Cell): string => `${cell.row},${cell.col}`;

/** The marks on a tile, if any. */
export const aurasAt = (state: GameState, cell: Cell): AuraLayer[] =>
  state.auras[auraKey(cell)] ?? [];

/* Mark the targeted tile — or, for a card with no target, the actor's own.
   Everything is fixed now, from the one marking it: the rounds, and each
   amount. An enemy marks where the player stands, and only within its
   card's reach, as with its attacks. */
function markTile(game: Game, effect: AuraEffect, play: Play): void {
  const { state, world } = game;
  const { actor, range } = play;
  const isPlayer = actor.id === state.playerId;
  // No target: the player's cards mark his own tile; an enemy or ally with
  // nobody to face marks nothing.
  if (!isPlayer && !play.target) return;
  const cell = play.target ?? entityCell(actor);

  if (!isPlayer && cellDistance(entityCell(actor), cell) > range) {
    noteNear(state, actor, `${entityDef(actor.defId).name} cannot reach.`);
    return;
  }
  if (!world.walkable(cell.row, cell.col)) return;

  const values = amountValues(state, actor, play.x);
  // Every mark of a type lasts its `auraRounds` longer, whoever lays it.
  const rounds = amountOf(effect.rounds, values) + stat(state, 'auraRounds', effect.type);
  if (rounds <= 0) return;
  // A gem's multiplier reaches the fire the card lights, too.
  const fix = (list: AuraEffect['effects']) => list.map((tile) => {
    const amount = amountOf(tile.amount, values);
    return { ...tile, amount: tile.kind === 'damage' ? scaled(amount, play.damageMul) : amount };
  });
  const effects = fix(effect.effects);
  const enter = effect.enter?.length ? fix(effect.enter) : undefined;
  const exit = effect.exit?.length ? fix(effect.exit) : undefined;

  // Every tile in the radius gets a mark of its own, so each counts down,
  // stacks and hits on its own like any other — once the tile's other marks
  // have had their say (`meet`). A type that spreads through another takes
  // that whole patch with it at once: fire lit on oil, the slick.
  const within = cellsWithin(game, cell, effect.radius ?? 0).filter((spot) => meet(game, effect.type, spot));
  const spots = spreadAcross(game, effect.type, within);
  const colour = auraType(effect.type)?.look.colour ?? '#ffffff';
  layMarks(game, spots, colour, () => {
    const layer: AuraLayer = { id: nextUid('mark'), effects, colour, rounds, ownerId: actor.id, type: effect.type };
    if (enter || exit) Object.assign(layer, { enter, exit, inside: [] });
    return layer;
  });
  catchFrom(game, effect.type, spots);
}

/* Put a fresh mark on each spot. Whoever is standing there gets it now, and
   that is their hit from this tile for the round. */
function layMarks(game: Game, spots: readonly Cell[], colour: string, make: () => AuraLayer): void {
  const { state } = game;
  if (spots.length) cue(state, { type: 'mark', cells: [...spots], colour });
  for (const spot of spots) {
    const layer = make();
    const key = auraKey(spot);
    (state.auras[key] ??= []).push(layer);
    const occupant = entityAt(state, spot.row, spot.col);
    if (occupant && !occupant.dead) {
      state.auraHits[`${occupant.id}@${key}`] = state.turn;
      applyTile(game, occupant, [layer]);
      crossMarks(game, occupant);
    }
  }
}

/** Salt for the stream that decides where marks spread. */
const SPREAD_STREAM = 0x5bd1;

/* Once a round, as marks count down, each mark whose type spreads may
   creep onto each neighbouring tile (four ways, walkable, not already
   holding its type): `spread` is the chance. The copy lasts a round less
   than the mark has left, so a spread dies out, and it meets what is there
   like any mark laid — a creeping fire still takes an oil slick. Whoever
   stands where it lands is hit at once, as by any new mark. The dice are
   their own stream, from the seed, the round and the tile, so a type that
   does not spread moves nothing in any seed. */
function spreadAuras(game: Game): void {
  const { state, world } = game;
  const growth: Array<{ cell: Cell; source: AuraLayer }> = [];
  for (const [key, layers] of Object.entries(state.auras)) {
    const [row, col] = key.split(',').map(Number) as [number, number];
    for (const layer of layers) {
      const chance = auraType(layer.type)?.spread ?? 0;
      if (!chance || layer.rounds <= 1) continue;
      ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).forEach(([dr, dc], dir) => {
        const cell = { row: row + dr, col: col + dc };
        if (!world.walkable(cell.row, cell.col)) return;
        if (aurasAt(state, cell).some((other) => other.type === layer.type)) return;
        if (growth.some((item) => sameCell(item.cell, cell) && item.source.type === layer.type)) return;
        const roll = nextFloat(createRng(hashSeed(state.seed, SPREAD_STREAM, state.turn, row, col, dir)));
        if (roll < chance) growth.push({ cell, source: layer });
      });
    }
  }
  for (const { cell, source } of growth) {
    const type = source.type!;
    if (!meet(game, type, cell)) continue;
    const spots = spreadAcross(game, type, [cell]);
    layMarks(game, spots, source.colour, () => {
      const layer: AuraLayer = { ...source, id: nextUid('mark'), effects: [...source.effects], rounds: source.rounds - 1 };
      if (source.enter || source.exit) layer.inside = [];
      return layer;
    });
    catchFrom(game, type, spots);
  }
}

/* ------------------------------ reactions ------------------------------- */

/* What happens when marks of two types meet on a tile is content: each
   aura type lists its `reactions` (game/auras.ts). A reaction holds
   whichever of the two was laid first, so "fire spreads through oil" is
   fire lit on a slick and oil poured on a fire alike. */

/** Take every mark of these types off a tile, taking back what their
 *  `enter` gave anyone on it. */
function clearTypes(game: Game, cell: Cell, types: ReadonlySet<string>): void {
  const { state } = game;
  const key = auraKey(cell);
  const layers = state.auras[key] ?? [];
  for (const layer of layers) if (layer.type && types.has(layer.type)) emptyMark(game, layer);
  const left = layers.filter((layer) => !layer.type || !types.has(layer.type));
  if (left.length) state.auras[key] = left;
  else delete state.auras[key];
}

/** Does a mark of either type `remove`, or `cancel` with, or refuse to be
 *  laid on the other? */
const reacts = (from: string | undefined, does: ReactionKind, to: string | undefined): boolean =>
  !!auraType(from)?.reactions?.some((reaction) => reaction.does === does && reaction.with === to);

/* A mark of `type` about to be laid on this tile meets the marks already
   there. Returns whether it is laid at all:

     - it cannot be laid on something it refuses, or that removes it
       (water puts fire out before it catches);
     - it and something it cancels with both go;
     - whatever it removes is taken off first. */
function meet(game: Game, type: string, cell: Cell): boolean {
  const here = [...new Set(aurasAt(game.state, cell).map((layer) => layer.type).filter((id): id is string => !!id))];
  if (here.some((other) => reacts(type, 'refuses', other) || reacts(other, 'removes', type))) return false;
  const cancelled = here.filter((other) => reacts(type, 'cancels', other) || reacts(other, 'cancels', type));
  if (cancelled.length) {
    clearTypes(game, cell, new Set(cancelled));
    note(game.state, `The ${auraType(type)?.name.toLowerCase() ?? 'mark'} and the ${cancelled.map((id) => auraType(id)?.name.toLowerCase() ?? id).join(' and the ')} cancel out.`);
    return false;
  }
  const removed = here.filter((other) => reacts(type, 'removes', other));
  if (removed.length) clearTypes(game, cell, new Set(removed));
  return true;
}

/* A mark of `type` laid on these tiles takes with it every patch of what it
   spreads through that they touch — a flood fill, four ways, across tiles
   holding it — and that patch is used up as it goes. Returns the tiles to
   mark: those given, and every patch tile. */
function spreadAcross(game: Game, type: string, from: readonly Cell[]): Cell[] {
  const { state } = game;
  const through = new Set((auraType(type)?.reactions ?? []).filter((reaction) => reaction.does === 'spreadsThrough').map((reaction) => reaction.with));
  if (!through.size) return [...from];
  const holds = (cell: Cell) => aurasAt(state, cell).some((layer) => !!layer.type && through.has(layer.type));
  const seen = new Set(from.map(auraKey));
  const spots = [...from];
  const queue = from.filter(holds);
  const patch = [...queue];
  while (queue.length) {
    const here = queue.pop()!;
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const next = { row: here.row + dr, col: here.col + dc };
      const key = auraKey(next);
      if (seen.has(key) || !holds(next)) continue;
      seen.add(key);
      spots.push(next);
      queue.push(next);
      patch.push(next);
    }
  }
  const names = new Set<string>();
  for (const cell of patch) {
    for (const layer of aurasAt(state, cell)) if (layer.type && through.has(layer.type)) names.add(auraType(layer.type)?.name.toLowerCase() ?? layer.type);
    clearTypes(game, cell, through);
  }
  if (names.size) note(state, `The ${[...names].join(' and the ')} catches.`);
  return spots;
}

/* The other way round: a mark of `type` laid where something that spreads
   through it already is — oil poured on a fire. It catches at once, and
   that mark takes the whole patch it now touches. Each new mark is a copy
   of the one it met: the longest-lasting, if there are several. */
function catchFrom(game: Game, type: string, spots: readonly Cell[]): void {
  const { state } = game;
  for (const other of Object.values(AURAS)) {
    if (!other.reactions?.some((reaction) => reaction.does === 'spreadsThrough' && reaction.with === type)) continue;
    const holding = (spot: Cell) => aurasAt(state, spot).filter((layer) => layer.type === other.id);
    const met = spots.flatMap(holding);
    if (!met.length) continue;
    const source = met.reduce((best, layer) => (layer.rounds > best.rounds ? layer : best));
    const caught = spreadAcross(game, other.id, spots.filter((spot) => holding(spot).length)).filter((spot) => !holding(spot).length);
    layMarks(game, caught, source.colour, () => {
      const layer: AuraLayer = { ...source, id: nextUid('mark'), effects: [...source.effects] };
      if (source.enter || source.exit) layer.inside = [];
      return layer;
    });
  }
}

/* What a tile does to whoever is on it: each effect as if they had played
   it on themselves. No bonuses — a fire burns the same for everyone. The
   fire stats are not a bonus of whoever lit it: they heat every fire, and
   `fireWard` keeps the player out of all of them. */
function applyTile(game: Game, entity: Entity, layers: readonly AuraLayer[]): void {
  const { state } = game;
  for (const layer of layers) {
    const owner = state.entities.find((item) => item.id === layer.ownerId);
    const effects = layerEffects(state, layer);
    applyTo(game, entity, warded(state, entity, layer) ? effects.filter((effect) => effect.kind !== 'damage') : effects, 'tile', owner);
  }
}

/** Is this creature kept out of this mark's damage — the player, by
 *  `auraWard` for its type? */
const warded = (state: GameState, entity: Entity, layer: AuraLayer): boolean =>
  !!layer.type && entity.id === state.playerId && stat(state, 'auraWard', layer.type) >= 1;

/** Every mark of one aura type on the floor, by tile. */
function marksOf(state: GameState, type: string | undefined): Array<{ cell: Cell; layers: AuraLayer[] }> {
  return Object.entries(state.auras).flatMap(([key, layers]) => {
    const found = layers.filter((layer) => !!type && layer.type === type);
    if (!found.length) return [];
    const [row, col] = key.split(',').map(Number);
    return [{ cell: { row: row!, col: col! }, layers: found }];
  });
}

/** How a pulse is drawn: a ring on every mark it reaches. */
const PULSE_COLOUR = '#feae34';

/* Prolong: every mark of one aura type on the floor lasts `rounds` longer.
   An aura has no side, so an enemy's marks last longer too. */
function prolong(game: Game, actor: Entity, type: string | undefined, rounds: number): void {
  const { state } = game;
  const marks = marksOf(state, type);
  if (rounds <= 0 || !marks.length) return;
  for (const { layers } of marks) for (const layer of layers) layer.rounds += rounds;
  cue(state, { type: 'mark', cells: marks.map((item) => item.cell), colour: PULSE_COLOUR });
  noteNear(state, actor, `Every ${auraNameOf(type)} lasts ${rounds} round${rounds === 1 ? '' : 's'} longer.`);
}

/* Pulse: every mark of one aura type hits whoever stands in it now, for
   its damage plus `extra`, through that type's aura stats — and credited
   to whoever laid it. It is a hit on top of the round's: it neither uses
   that up nor needs it. */
function pulse(game: Game, actor: Entity, type: string | undefined, extra: number): void {
  const { state } = game;
  const marks = marksOf(state, type);
  if (!marks.length) return;
  cue(state, { type: 'mark', cells: marks.map((item) => item.cell), colour: PULSE_COLOUR });
  for (const { cell, layers } of marks) {
    for (const layer of layers) {
      const victim = entityAt(state, cell.row, cell.col);
      if (!victim || victim.dead || warded(state, victim, layer)) continue;
      const owner = state.entities.find((item) => item.id === layer.ownerId);
      const hits = layer.effects
        .filter((effect) => effect.kind === 'damage')
        .map((effect) => ({ kind: 'damage' as const, amount: auraHit(state, layer.type, effect.amount, extra) }));
      applyTo(game, victim, hits, 'tile', owner);
    }
  }
  noteNear(state, actor, `Every ${auraNameOf(type)} pulses.`);
}

/** What a mark's hit of `amount` comes to now: (it + its type's
 *  `auraDamage` + any `extra`) × its type's `auraMultiplier`. Worked out as
 *  it hits, not when it was laid, so a boon reaches marks already down —
 *  every mark of the type, whoever laid it. At the base stats it is the
 *  amount itself. */
export const auraHit = (state: GameState, type: string | undefined, amount: number, extra = 0): number =>
  (amount + stat(state, 'auraDamage', type) + extra) * stat(state, 'auraMultiplier', type);

/** A mark's effects as they would land now — its damage through its type's
 *  aura stats. `list` is which of its lists: its effects, enter or exit.
 *  For the rules, the tile's tooltip and the bot alike. */
export function layerEffects(state: GameState, layer: AuraLayer, list: readonly TileEffect[] = layer.effects): TileEffect[] {
  if (!layer.type) return [...list];
  return list.map((effect) => (effect.kind === 'damage' ? { kind: 'damage', amount: auraHit(state, layer.type, effect.amount) } : effect));
}

/* Effects landing on a creature as if it had played them on itself: Damage
   hurts it, Block and Heal land on it, Energy/Draw/Movement only matter to
   the player. Shared by marked tiles, bursts (their bonuses already in the
   amounts) and Laters. `source` is credited with the damage. */
function applyTo(
  game: Game,
  entity: Entity,
  effects: readonly TileEffect[],
  via: HitVia,
  source?: Entity,
): void {
  const { state } = game;
  const isPlayer = entity.id === state.playerId;
  for (const { kind, amount, random } of effects) {
    if (entity.dead) return;
    switch (kind) {
      case 'damage': dealDamage(game, entity, amount, { source, via }); break;
      case 'block': gainBlock(state, entity, amount); break;
      case 'loseBlock': entity.block = Math.max(0, entity.block - amount); break;
      case 'thorns': gainThorns(state, entity, amount); break;
      case 'heal': heal(state, entity, amount); break;
      case 'power': gainPower(state, entity, amount); break;
      case 'losePower': losePower(state, entity, amount); break;
      case 'energy': if (isPlayer) state.energy += amount; break;
      case 'draw': if (isPlayer) drawCards(state, amount); break;
      case 'discard': if (isPlayer) makeDiscard(state, amount, random); break;
      case 'movement': if (isPlayer) state.movement += amount; break;
      default: break;
    }
  }
}

/* ------------------------------ areas ----------------------------------- */

/** The walkable tiles within `radius` steps of a tile — a diamond, measured
 *  the way range is. Radius 0 is the tile alone. */
export function cellsWithin(game: Game, center: Cell, radius: number): Cell[] {
  const cells: Cell[] = [];
  for (let row = center.row - radius; row <= center.row + radius; row += 1) {
    for (let col = center.col - radius; col <= center.col + radius; col += 1) {
      const cell = { row, col };
      if (cellDistance(cell, center) <= radius && game.world.walkable(row, col)) cells.push(cell);
    }
  }
  return cells;
}

/** Is this creature one a burst with these `affects` hits? */
function caughtBy(actor: Entity, target: Entity, affects: AreaEffect['affects']): boolean {
  if (affects === 'foes') return !sameSide(actor, target);
  if (affects === 'friends') return sameSide(actor, target);
  return true;
}

/* A burst: everyone within the radius of the target, once, at once — the
   caster too, if it is inside, unless `affects` narrows it. Amounts come
   from the caster, and damage adds its bonuses, as its own attack would.
   An enemy or ally aims at its foe's tile, and only within its reach. */
function burst(game: Game, effect: AreaEffect, play: Play): void {
  const { state } = game;
  const { actor, range } = play;
  const isPlayer = actor.id === state.playerId;
  if (!isPlayer && !play.target) return;
  const center = play.target ?? entityCell(actor);
  if (!isPlayer && cellDistance(entityCell(actor), center) > range) {
    noteNear(state, actor, `${entityDef(actor.defId).name} cannot reach.`);
    return;
  }

  const cells = cellsWithin(game, center, effect.radius);
  const values = amountValues(state, actor, play.x);
  // A burst is the caster's own attack: its damage adds the caster's power —
  // unless it was worked out from power — and the player's damageBonus.
  // A Later inside is fixed now, from the caster, as it lands on each one
  // caught: its effects are theirs to take in due course, as if their own.
  const bonus = isPlayer ? stat(state, 'damageBonus') : 0;
  const effects = effect.effects.map((inner): TileEffect | { later: true; rounds: number; effects: Effect[] } => {
    if (isLater(inner)) {
      const fixed = fixAmounts(inner, values) as LaterEffect;
      return { later: true, rounds: fixed.rounds as number, effects: fixed.effects };
    }
    const amount = amountOf(inner.amount, values);
    if (inner.kind === 'block') return { ...inner, amount: scaled(amount, play.blockMul) };
    return { ...inner, amount: inner.kind === 'damage' ? scaled(amount + bonus + (readsPower(inner.amount) ? 0 : actor.power), play.damageMul) : amount };
  });

  // Who is caught is decided before anything lands, so a creature killed
  // part-way does not change who else is hit.
  const caught = state.entities.filter((entity) =>
    !entity.dead && cellDistance(entityCell(entity), center) <= effect.radius && caughtBy(actor, entity, effect.affects));
  // Cued before anything lands, so the flash goes off under the hits.
  cue(state, { type: 'burst', center, cells, colour: effect.colour });
  for (const entity of caught) {
    for (const item of effects) {
      if ('later' in item) scheduleOn(game, entity, item.rounds, item.effects);
      else applyTo(game, entity, [item], 'burst', actor);
    }
  }
  noteNear(state, actor, `${entityDef(actor.defId).name}'s burst catches ${caught.length}.`);
}

/** What playing this card at this tile would cover — for the aiming preview:
 *  the tiles of its widest area (burst or marked radius), and the creatures
 *  on the player's side that its bursts would catch. */
export function areaPreview(game: Game, def: CardDefinition, target: Cell): { cells: Cell[]; friends: Entity[] } {
  const { state } = game;
  const self = player(state);
  let radius = -1;
  const friends = new Set<Entity>();
  for (const effect of def.effects) {
    const r = isArea(effect) ? effect.radius : isAura(effect) ? (effect.radius ?? 0) : -1;
    radius = Math.max(radius, r);
    if (!isArea(effect)) continue;
    for (const entity of state.entities) {
      if (entity.dead || !sameSide(self, entity) || !caughtBy(self, entity, effect.affects)) continue;
      if (cellDistance(entityCell(entity), target) <= effect.radius) friends.add(entity);
    }
  }
  return { cells: radius < 0 ? [] : cellsWithin(game, target, radius), friends: [...friends] };
}

/* ------------------------------ aura helpers -------------------------- */

/** Hit an entity with the tile it is on — at most once per round per tile.
 *  Called when it steps onto a tile, and as each of its turns begins. */
function triggerTile(game: Game, entity: Entity): void {
  const { state } = game;
  if (entity.dead) return;
  crossMarks(game, entity);
  const key = auraKey(entityCell(entity));
  const layers = state.auras[key];
  if (!layers?.length) return;
  // A portal is a way, not a hazard: it takes the player whenever he steps
  // on, and nobody else. The next tick carries him down.
  if (entity.id === state.playerId && layers.some((layer) => layer.portal)) {
    entity.path = [];
    state.descending = true;
  }
  const hit = `${entity.id}@${key}`;
  if (state.auraHits[hit] === state.turn) return;
  state.auraHits[hit] = state.turn;
  applyTile(game, entity, layers);
}

/* Enter and exit: a mark with either keeps a list of who is inside it.
   Whoever is on its tile and not yet inside gets the `enter`; whoever is
   inside but no longer on it gets the `exit`. Called wherever a creature
   arrives — every step, push, pull and leap ends in `triggerTile` — and
   when a tile is marked under one. Unlike `effects`, this has no
   once-a-round limit: every arrival enters and every departure leaves. */
function crossMarks(game: Game, entity: Entity): void {
  const { state } = game;
  const here = auraKey(entityCell(entity));
  for (const [key, layers] of Object.entries(state.auras)) {
    for (const layer of layers) {
      if (!layer.inside) continue;
      const inside = layer.inside.includes(entity.id);
      const on = key === here && !entity.dead;
      if (inside === on) continue;
      if (on) {
        layer.inside.push(entity.id);
        if (layer.enter) applyTile(game, entity, [{ ...layer, effects: layer.enter }]);
      } else {
        leaveMark(game, entity, layer);
      }
    }
  }
}

/** Off a mark's tile, or the mark gone from under it: the `exit`, once. */
function leaveMark(game: Game, entity: Entity, layer: AuraLayer): void {
  layer.inside = layer.inside?.filter((id) => id !== entity.id);
  if (layer.exit && !entity.dead) applyTile(game, entity, [{ ...layer, effects: layer.exit }]);
}

/** Every mark's `exit` for whoever is inside it, as the mark goes. */
function emptyMark(game: Game, layer: AuraLayer): void {
  for (const id of layer.inside ?? []) {
    const entity = game.state.entities.find((item) => item.id === id);
    if (entity) leaveMark(game, entity, layer);
  }
}

/** A new round: every mark loses one, and the ones that run out are gone —
 *  taking back what their `enter` gave anyone still standing on them. */
function ageAuras(game: Game): void {
  const { state } = game;
  for (const [key, layers] of Object.entries(state.auras)) {
    // Portals never run out; every other mark loses a round.
    const left = layers.filter((layer) => layer.portal || layer.shop || (layer.rounds -= 1) > 0);
    for (const layer of layers) if (!left.includes(layer)) emptyMark(game, layer);
    if (left.length) state.auras[key] = left;
    else delete state.auras[key];
  }
  state.auraHits = {};
}

/* The one place that knows what every verb does, for both sides. Bonuses
   from the stat table are the player's; an enemy's only bonus is its
   `power`. Verbs that spend a resource only one side has are no-ops for
   the other, so a stray `draw` in an enemy deck is harmless.

   A scaled amount is worked out here, as the effect happens — after the
   ones before it on the same card — so "gain 5 block, then deal damage
   equal to your block" counts the new block. */
function resolveEffect(game: Game, effect: Effect, play: Play): void {
  const { state } = game;
  const { actor, target, range } = play;
  const isPlayer = actor.id === state.playerId;
  if (isAura(effect)) {
    markTile(game, effect, play);
    return;
  }
  if (isSummon(effect)) {
    summon(game, effect, play);
    return;
  }
  if (isArea(effect)) {
    burst(game, effect, play);
    return;
  }
  if (isLater(effect)) {
    schedule(game, effect, play);
    return;
  }
  if (isBoon(effect)) {
    grantBoon(game, effect, play);
    return;
  }
  if (isTrail(effect)) {
    startTrail(game, effect, play);
    return;
  }
  const amount = amountOf(effect.amount, amountValues(state, actor, play.x));

  switch (effect.kind) {
    case 'damage': {
      const victim = target && entityAt(state, target.row, target.col);
      // Never one's own side: an ally's blow lands on enemies only.
      if (!victim || victim === actor || sameSide(actor, victim)) break;
      if (!isPlayer && cellDistance(entityCell(actor), entityCell(victim)) > range) {
        noteNear(state, actor, `${entityDef(actor.defId).name} cannot reach.`);
        break;
      }
      faceToward(actor, entityCell(victim));
      if (!isPlayer) setAnimation(actor, 'attack');
      // Power adds to every blow — once: a blow worked out from power has
      // counted it already.
      const power = readsPower(effect.amount) ? 0 : actor.power;
      const bonus = power + (isPlayer ? stat(state, 'damageBonus') : 0) + highGroundBonus(game, actor, victim);
      // Ranged only if it has somewhere to fly: a far-reaching card played on
      // something adjacent — or just pulled in — lands like a swing.
      const ranged = range > 1 && cellDistance(entityCell(actor), entityCell(victim)) > 1;
      dealDamage(game, victim, scaled(amount + bonus, play.damageMul), { source: actor, via: 'blow', ranged });
      break;
    }
    case 'block':
      gainBlock(state, actor, scaled(amount + (isPlayer ? stat(state, 'blockBonus') : 0), play.blockMul));
      if (!isPlayer) noteNear(state, actor, `${entityDef(actor.defId).name} braces.`);
      break;
    case 'loseBlock':
      // No bonus: blockBonus makes gaining block better, not losing it worse.
      actor.block = Math.max(0, actor.block - amount);
      break;
    case 'thorns':
      gainThorns(state, actor, amount);
      break;
    case 'heal':
      heal(state, actor, amount);
      break;
    case 'power':
      gainPower(state, actor, amount);
      if (!isPlayer) noteNear(state, actor, `${entityDef(actor.defId).name} grows stronger.`);
      break;
    case 'losePower':
      losePower(state, actor, amount);
      break;
    case 'advance':
      // A guardian keeps its post until it wakes.
      if (!isPlayer && play.goal && !asleep(state, actor)) advance(game, actor, amount, range, play.goal);
      break;
    case 'tame': {
      const victim = target && entityAt(state, target.row, target.col);
      if (!isPlayer || !victim || victim.dead || victim.faction !== 'enemy') break;
      const name = entityDef(victim.defId).name;
      if (entityDef(victim.defId).guardian) {
        note(state, `${name} cannot be tamed.`);
        break;
      }
      if (victim.hp > amount) {
        note(state, `${name} is too strong to tame.`);
        break;
      }
      if (allies(state).length >= stat(state, 'maxAllies')) {
        note(state, 'No room for another ally.');
        break;
      }
      // It joins, gives up what it carried, and draws a card of its own
      // straight away, so it acts for you this very round.
      victim.faction = 'ally';
      victim.reward = null;
      victim.engaged = true;
      const cardId = drawIntent(state, victim);
      victim.intent = cardId ? { cardId, label: intentDef(cardId).name } : null;
      record(state, { type: 'enemy_tamed', enemy: victim.defId, health: victim.hp, row: victim.row });
      cue(state, { type: 'tame', target: victim.id, cell: entityCell(victim) });
      note(state, `${name} joins you.`);
      break;
    }
    case 'mend': {
      const creature = target && entityAt(state, target.row, target.col);
      if (!creature || creature.dead || creature === actor || !sameSide(actor, creature)) break;
      heal(state, creature, amount);
      break;
    }
    case 'push':
    case 'pull': {
      const victim = target && entityAt(state, target.row, target.col);
      if (!victim || victim.dead || victim === actor) break;
      if (!isPlayer && cellDistance(entityCell(actor), entityCell(victim)) > range) {
        noteNear(state, actor, `${entityDef(actor.defId).name} cannot reach.`);
        break;
      }
      const moved = shove(game, actor, victim, amount, effect.kind === 'pull');
      // The rest of the card follows the creature to where it now stands:
      // "pull it in, then hit it" still hits it.
      if (moved) play.target = moved;
      break;
    }
    case 'prolong':
      prolong(game, actor, effect.aura, amount);
      break;
    case 'echo':
      if (isPlayer) state.echo += amount;
      break;
    case 'command': {
      // The ally's telegraphed card, queued to play out now, a step at a
      // time as the enemy phase would — `tick` takes it in the player's.
      const ally = target && entityAt(state, target.row, target.col);
      if (!isPlayer || !ally || ally.dead || ally.faction !== 'ally' || !ally.intent) break;
      const cardId = ally.intent.cardId;
      state.queue.push(...intentDef(cardId).effects.map((_, index) => ({ entityId: ally.id, cardId, index, commanded: true as const })));
      note(state, `${entityDef(ally.defId).name} acts at your command.`);
      break;
    }
    case 'pulse':
      pulse(game, actor, effect.aura, amount);
      break;
    case 'movement':
      if (isPlayer) state.movement += amount;
      break;
    case 'energy':
      if (isPlayer) state.energy += amount;
      break;
    case 'draw':
      if (isPlayer) drawCards(state, amount);
      break;
    case 'discard':
      if (isPlayer) makeDiscard(state, amount, effect.random);
      break;
    case 'step':
      // A leap: straight to the cell, no path, no movement spent.
      if (isPlayer && target) {
        actor.motion = { from: entityCell(actor), to: target, t: 0, speed: WALK_SPEED * 1.6 };
        actor.path = [];
        setAnimation(actor, 'walk');
      }
      break;
  }
}

/* ------------------------------ guardians ------------------------------ */

/** How many rows from the end of a floor the player can come before its
 *  guardian wakes and leaves its post. */
export const GUARDIAN_WAKE_ROWS = 9;

/** Is this a floor's guardian that has not woken yet? */
const asleep = (state: GameState, entity: Entity): boolean =>
  state.gates.some((gate) => gate.guardianId === entity.id && !gate.awake);

/** Wake a floor's guardian, if this is one still asleep: from now on it
 *  closes in. Announced, because the fight has changed. */
function wakeGuardian(game: Game, entity: Entity): void {
  const { state } = game;
  const gate = state.gates.find((item) => item.guardianId === entity.id && !item.awake);
  if (!gate) return;
  gate.awake = true;
  if (entity.dead) return;
  const name = entityDef(entity.defId).name;
  cue(state, { type: 'guardian', target: entity.id, cell: entityCell(entity), name });
  note(state, `The ${name} wakes!`);
}

/** Close to the end of the floor: its guardian wakes. */
function watchGates(game: Game): void {
  const { state } = game;
  const self = player(state);
  for (const gate of state.gates) {
    if (gate.awake || self.row < gate.row - GUARDIAN_WAKE_ROWS) continue;
    const guardian = state.entities.find((entity) => entity.id === gate.guardianId);
    if (guardian) wakeGuardian(game, guardian);
  }
}

/* ------------------------------ knockback ------------------------------ */

/** How long knockback takes to cross one tile, in seconds. Quick: a shove,
 *  not a walk. */
const SHOVE_TIME = 0.09;

/* Knock a creature straight back from the actor, or drag it toward the
   actor, a tile at a time by the same rule as walking: walkable, empty,
   and no more than a layer up or down. Each tile it goes the way that
   moves it most — the longer of the two directions between them — and
   takes the other if that one is blocked.

   A pull stops beside the actor. A push stopped short by a wall or the
   edge hurts it `slamDamage` for each tile it had left; stopped by another
   creature, that one takes the same — so knocking an enemy into its
   neighbour hurts both, whichever side the neighbour is on. Guardians hold
   their ground.

   Where it lands is decided now, and it stands there at once as far as the
   rules know; its motion only carries the picture across. The landing
   tile's marks go off when that motion ends, as a step's would. Returns
   where it ended up, or null if it did not move. */
function shove(game: Game, actor: Entity, victim: Entity, tiles: number, pull: boolean): Cell | null {
  const { state } = game;
  const name = entityDef(victim.defId).name;
  if (tiles <= 0) return null;
  // Guardians can be moved like anything else, and it wakes them.
  wakeGuardian(game, victim);

  const origin = entityCell(actor);
  const from = entityCell(victim);
  let here = from;
  let moved = 0;
  let stoppedBy: Entity | undefined;
  let blocked = false;
  while (moved < tiles) {
    if (pull && cellDistance(here, origin) <= 1) break;
    const next = shoveStep(game, here, origin, pull, victim);
    if (!next.cell) {
      stoppedBy = next.creature;
      blocked = true;
      break;
    }
    here = next.cell;
    moved += 1;
  }

  const left = pull || !blocked ? 0 : tiles - moved;
  const slam = left * (actor.id === state.playerId ? stat(state, 'slamDamage') : resolveStat('slamDamage', []));

  if (moved) {
    victim.row = here.row;
    victim.col = here.col;
    victim.path = [];
    victim.motion = { from, to: here, t: 0, speed: 1 / (SHOVE_TIME * moved) };
    note(state, `${name} is ${pull ? 'pulled' : 'knocked back'} ${moved}.`);
  }
  cue(state, { type: 'shove', target: victim.id, side: victim.faction, from, to: here, origin, pull, slam });

  if (slam > 0) {
    note(state, stoppedBy ? `${name} slams into ${entityDef(stoppedBy.defId).name}.` : `${name} slams into the wall.`);
    dealDamage(game, victim, slam, { source: actor, via: 'slam' });
    if (stoppedBy && !stoppedBy.dead) dealDamage(game, stoppedBy, slam, { source: actor, via: 'slam' });
  }
  return moved ? here : null;
}

/** The next tile of a push or pull — or, if there is none, the creature
 *  standing where it was knocked, if that is what stopped it. */
function shoveStep(game: Game, here: Cell, origin: Cell, pull: boolean, victim: Entity): { cell?: Cell; creature?: Entity } {
  const { state, world } = game;
  const away = pull ? -1 : 1;
  const dRow = Math.sign(here.row - origin.row) * away;
  const dCol = Math.sign(here.col - origin.col) * away;
  // The longer way first; the other, if there is one, only when that fails.
  const rowFirst = Math.abs(here.row - origin.row) >= Math.abs(here.col - origin.col);
  const tries = (rowFirst ? [[dRow, 0], [0, dCol]] : [[0, dCol], [dRow, 0]])
    .filter(([r, c]) => r !== 0 || c !== 0)
    .map(([r, c]) => ({ row: here.row + r!, col: here.col + c! }));
  for (const cell of tries) {
    const other = entityAt(state, cell.row, cell.col);
    if ((!other || other === victim) && canEnter(world, here, cell.row, cell.col)) return { cell };
  }
  const first = tries[0];
  const other = first && entityAt(state, first.row, first.col);
  return { creature: other && other !== victim ? other : undefined };
}

function faceToward(entity: Entity, cell: Cell): void {
  const dx = cell.col - entity.col - (cell.row - entity.row);
  if (dx !== 0) entity.facing = dx > 0 ? 1 : -1;
}

/* An enemy walks up to `steps` tiles toward the player and stops as soon
   as the card it is playing can reach — a spitter has no reason to walk
   into melee. It paths to the player's own cell, which is how it finds the
   way round obstacles, then keeps only the stretch it will actually walk.
   */
function advance(game: Game, enemy: Entity, steps: number, reach: number, goal: Entity): void {
  const { state, world } = game;
  const target = entityCell(goal);
  if (steps <= 0 || cellDistance(entityCell(enemy), target) <= reach) return;

  const path = findPath(world, entityCell(enemy), target, {
    maxCost: steps + 12,
    blocked: occupied(state, goal),
  });
  if (!path) return;

  const walk: Cell[] = [];
  for (const cell of path) {
    if (walk.length >= steps) break;
    if (cell.row === target.row && cell.col === target.col) break;
    walk.push(cell);
    if (cellDistance(cell, target) <= reach) break;
  }
  if (!walk.length) return;

  enemy.path = walk;
  startStep(enemy);
  noteNear(state, enemy, `${entityDef(enemy.defId).name} ${sameSide(enemy, goal) ? 'follows you' : 'closes in'}.`);
}

/* The other thing a card can be: a way to cover ground. Discarding pays no
   energy and asks for no target, so the choice on every card is between
   what it does and how far it carries you. */
export function discardForMovement(game: Game, uid: string): boolean {
  const { state } = game;
  if (state.phase !== 'player' || isBusy(state) || holding(state)) return false;

  const card = handCard(state, uid);
  if (!card) return false;

  const def = cardDef(card.defId);
  const gained = cardMovement(def) + stat(state, 'movementBonus');

  state.hand = state.hand.filter((item) => item.uid !== uid);
  state.discardPile.push(card);
  state.movement += gained;
  note(state, `Discarded ${def.name} for ${gained} movement.`);
  record(state, { type: 'card_discarded', card: def.id, rarity: def.rarity, movement: gained, bulk: false });
  cue(state, { type: 'discard', count: 1 });
  return true;
}

/** Trade the whole hand in at once. Returns the movement gained. */
export function discardAllForMovement(game: Game): number {
  const { state } = game;
  if (state.phase !== 'player' || isBusy(state) || holding(state)) return 0;
  if (!state.hand.length) return 0;

  const bonus = stat(state, 'movementBonus');
  const count = state.hand.length;
  let gained = 0;

  for (const card of state.hand) {
    const def = cardDef(card.defId);
    const worth = cardMovement(def) + bonus;
    gained += worth;
    state.discardPile.push(card);
    // One event per card, so per-card discard counts stay honest.
    record(state, { type: 'card_discarded', card: def.id, rarity: def.rarity, movement: worth, bulk: true });
  }
  state.hand = [];
  state.movement += gained;

  note(state, `Discarded ${count} card${count === 1 ? '' : 's'} for ${gained} movement.`);
  cue(state, { type: 'discard', count });
  return gained;
}

/** What the whole hand is worth as movement, without spending it. */
export function handMovementValue(state: GameState): number {
  const bonus = stat(state, 'movementBonus');
  return state.hand.reduce((sum, card) => sum + cardMovement(cardDef(card.defId)) + bonus, 0);
}

export function playCard(game: Game, uid: string, target: Cell | null = null): boolean {
  const { state } = game;
  if (!canPlay(game, uid)) return false;

  const card = handCard(state, uid)!;
  // What this copy costs: its gems may have changed it.
  const def = gemmedDef(cardDef(card.defId), card);
  if ((def.targeting === 'cell' || def.targeting === 'enemy')) {
    if (!target || !isValidTarget(game, uid, target)) return false;
  }

  // An X card spends everything, and its effects (and its gems') read how
  // much that was as X.
  const spent = energySpent(def, state.energy);
  state.energy -= spent;
  state.hand = state.hand.filter((item) => item.uid !== uid);
  state.discardPile.push(card);
  note(state, `Played ${def.name}.`);
  record(state, { type: 'card_played', card: def.id, rarity: def.rarity, gems: gemsOf(card), energy: spent });
  cue(state, { type: 'play', card: def.id, attack: def.targeting === 'enemy', ranged: def.range > 1 });

  const self = player(state);
  if (target) {
    const dx = target.col - self.col - (target.row - self.row);
    self.facing = dx >= 0 ? 1 : -1;
    // Swing for something adjacent, throw for anything further off.
    if (def.targeting === 'enemy') setAnimation(self, def.range > 1 ? 'ranged' : 'attack');
  }

  // Echo: this card happens twice — taken before it resolves, so an Echo
  // echoed hands on two more rather than using up its own.
  const times = state.echo > 0 ? 2 : 1;
  if (times > 1) {
    state.echo -= 1;
    note(state, `${def.name} echoes.`);
  }
  // X was spent once, above, and both times read the same X.
  const mods = gemMods(card);
  // Gems are socketed into this instance, so only this copy carries them.
  // A gem's mark needs the card's target: on a card with none it would set
  // the player's own tile alight, so there it does nothing.
  const once = [
    ...def.effects,
    ...gemsOf(card).flatMap((gemId) => gemDef(gemId).effects).filter((effect) => target || !isAura(effect)),
  ];
  const effects = times > 1 ? [...once, ...once] : once;
  carryOut(game, { effects, target, range: def.range, x: spent, damageMul: mods.damage, blockMul: mods.block });
  return true;
}

/* A card's effects, in order — stopping wherever the player has cards to
   choose to discard. What is left waits in `state.paused` until he has, so
   "discard 2, then draw 2" draws after the choice, not under it. */
function carryOut(game: Game, card: PausedCard): void {
  const { state } = game;
  const { effects, ...rest } = card;
  const play: Play = { actor: player(state), ...rest };
  for (let i = 0; i < effects.length; i += 1) {
    resolveEffect(game, effects[i]!, play);
    if (discardsDue(state)) {
      // `play.target` may have moved with a creature pulled or pushed.
      state.paused = { ...card, target: play.target, effects: effects.slice(i + 1) };
      return;
    }
  }
  fire(game, 'cardPlayed');
}

/** The choice is made: the card that was waiting on it, if any, goes on. */
function resumeCard(game: Game): void {
  const { state } = game;
  const card = state.paused;
  if (!card) return;
  state.paused = null;
  carryOut(game, card);
}

/* ------------------------------ movement -------------------------------- */

function startStep(entity: Entity): void {
  const next = entity.path.shift();
  if (!next) {
    setAnimation(entity, 'idle');
    return;
  }
  const from = entityCell(entity);
  const dx = next.col - from.col - (next.row - from.row);
  if (dx !== 0) entity.facing = dx > 0 ? 1 : -1;
  entity.motion = { from, to: next, t: 0, speed: WALK_SPEED };
  setAnimation(entity, 'walk');
}

/** Walk the player to a cell, if it is in range and reachable. */
export function movePlayerTo(game: Game, cell: Cell): boolean {
  const { state, world } = game;
  if (state.phase !== 'player' || isBusy(state) || holding(state)) return false;

  const self = player(state);
  const options = playerMoveOptions(game);
  const from = entityCell(self);
  const path = findPath(world, from, cell, { ...options, maxCost: state.movement });
  if (!path || !path.length) return false;

  // Count before handing the path over: startStep shifts cells off it.
  const steps = path.length;
  const cost = pathCost(from, path, options);
  if (cost > state.movement) return false;

  state.movement -= cost;
  state.moved += steps;
  self.path = path;
  startStep(self);
  note(state, `Moved ${steps} cell${steps === 1 ? '' : 's'}.`);
  return true;
}

/* ------------------------------ floors ---------------------------------- */

/** A portal is drawn as a white mark. */
const PORTAL_COLOUR = '#ffffff';

/* A way off the floor: a white mark that never fades and takes only the
   player — down to the next floor, or, on the last, out, ending the run. */
function openPortal(game: Game, cell: Cell): void {
  const { state } = game;
  const key = auraKey(cell);
  if (state.auras[key]?.some((layer) => layer.portal)) return;
  const kind = state.floor >= LAYOUT.floors - 1 ? 'out' : 'down';
  (state.auras[key] ??= []).push({
    id: nextUid('portal'),
    effects: [],
    colour: PORTAL_COLOUR,
    rounds: 0,
    ownerId: state.playerId,
    portal: kind,
  });
  cue(state, { type: 'portal', cell, way: kind });
  note(state, kind === 'out' ? 'The way out opens.' : 'A way down opens.');
}

function settleOn(entity: Entity, cell: Cell): void {
  entity.row = cell.row;
  entity.col = cell.col;
  entity.motion = null;
  entity.path = [];
  setAnimation(entity, 'idle');
}

/** Put the run on a floor. Only its rows exist from now on; the player
 *  arrives a few rows in, with his allies as close beside him as there is
 *  room; and everything of the floor he left — its enemies, marks and
 *  bursts — is gone. What he carries stays: deck, health, talismans. */
export function enterFloor(game: Game, floor: number): void {
  const { state, world } = game;
  const self = player(state);
  const party = allies(state);
  const { first, last } = floorRows(floor);
  // Leaving the floor is leaving its marks: whatever they gave is taken back.
  for (const layers of Object.values(state.auras)) for (const layer of layers) emptyMark(game, layer);
  state.floor = floor;
  world.setBounds(first, last);
  state.ground = freshGround(first);

  const arrival = arrivalOn(world, floor);
  settleOn(self, arrival);
  state.entities = [self];
  const spots = [...reachable(world, arrival, 4).values()]
    .filter((entry) => entry.cost >= 1)
    .sort((a, b) => a.cost - b.cost || a.cell.row - b.cell.row || a.cell.col - b.cell.col)
    .map((entry) => entry.cell);
  for (const friend of party) {
    const spot = spots.find((cell) => !entityAt(state, cell.row, cell.col));
    if (!spot) break;
    settleOn(friend, spot);
    state.entities.push(friend);
  }

  state.auras = {};
  state.auraHits = {};
  state.gates = [];
  state.shops = [];
  state.shopOpen = false;
  // Whatever was populated went with the old floor. Entering the same floor
  // again (a zone trial on the first one) populates it afresh.
  state.spawnedChunks = [];
  // What the player and the allies who came along are owed still comes due,
  // and the trails they are laying go on.
  state.later = state.later.filter((entry) => state.entities.some((entity) => entity.id === entry.actorId));
  state.trails = state.trails.filter((trail) => state.entities.some((entity) => entity.id === trail.actorId));
  state.queue = [];
  state.paused = null;
  state.descending = false;
}

/** Start a run's play on a given floor — and, for a look at its later
 *  stretches, at the start of one of its chunks (from 1) — as a fresh first
 *  turn. For trying a zone out; the hand already dealt is kept. */
export function startOnFloor(game: Game, floor: number, chunk = 1): void {
  const { state, world } = game;
  enterFloor(game, floor);
  if (chunk > 1) {
    const start = floorRows(floor).first + (chunk - 1) * CHUNK_ROWS;
    const row = start + START_ROW;
    // The chunks before it have gone, as they would have by now in a run.
    state.ground = freshGround(start);
    world.setBounds(start, floorRows(floor).last);
    const cols = Array.from({ length: world.width }, (_, col) => col).filter((col) => world.walkable(row, col));
    const onTrail = cols.filter((col) => surfaceKind(world.stackAt(row, col)) === 'trail');
    const choices = onTrail.length ? onTrail : cols;
    if (choices.length) settleOn(player(state), { row, col: choices[Math.floor(choices.length / 2)]! });
  }
  state.turn = 0;
  beginTurn(game);
}

/* Through a portal: down to the next floor as a fresh turn on fresh
   ground — or out of the last floor, which wins the run. */
function descend(game: Game): void {
  const { state } = game;
  state.descending = false;
  if (state.floor >= LAYOUT.floors - 1) {
    note(state, 'Out into the light.');
    record(state, { type: 'run_won', turn: state.turn });
    endRun(state, 'won');
    state.phase = 'victory';
    return;
  }
  enterFloor(game, state.floor + 1);
  cue(state, { type: 'descend', floor: state.floor });
  note(state, `Down to ${ZONES[state.floor]!.name}.`);
  // Each floor is begun at full health: the fight is the floor, not the
  // wear the last one left.
  heal(state, player(state), player(state).maxHp);
  // Recorded now, as he arrives: rows are counted as depth through the
  // whole run, so the new floor's first rows — and its zone — are progress.
  trackProgress(game);
  beginTurn(game);
}

/* ------------------------------ collapse -------------------------------- */

/* The floor collapses behind the player, so standing still is not a plan: a
   safe corner to cycle the deck in does not stay one. Rows at its back edge
   crack each turn, the first of them as he arrives, and fall as the next
   turn begins: half of those behind him, or `collapseRows` if that is
   more. So getting ahead never buys many turns of rest — the further ahead,
   the faster it comes — and half never reaches him: only the minimum can
   crack the ground he stands on. Whatever is on them
   falls too, the player included — and that is the end of the run. The
   floor's last `LASTING_ROWS` never go: there is nowhere further on to
   drive him, and the fight with its guardian needs ground to stand on.

   `collapseRows` is a stat, so a talisman or a boon can slow it. */

/** How much of the ground behind the player cracks each turn, at least. */
const COLLAPSE_SHARE = 0.5;

/** Rows at the end of every floor that never collapse. The same as how near
 *  its guardian lets him come, so there is no safe ground beside one that
 *  is still asleep. */
export const LASTING_ROWS = GUARDIAN_WAKE_ROWS;

/** What killed him, for the analytics and the ending, when the ground did. */
export const COLLAPSE = 'collapse';

/** The rows the player has been standing back from, or on, give way. */
function dropGround(game: Game): void {
  const { state, world } = game;
  const { ground } = state;
  if (!ground.cracked) return;
  const from = ground.edge;
  const to = from + ground.cracked - 1;
  ground.edge = to + 1;
  ground.cracked = 0;
  world.setBounds(ground.edge, floorRows(state.floor).last);
  cue(state, { type: 'collapse', from, to });

  // Only the way off the floor must survive its ground.
  const final = state.gates.find((gate) => gate.final);
  let wayLost = false;
  for (const entity of state.entities) {
    if (entity.dead || entity.row > to) continue;
    if (entity.id === final?.guardianId) wayLost = true;
    fallAway(state, entity);
  }
  // The marks go with their tiles. Nobody is left on one to take its exit.
  for (const [key, layers] of Object.entries(state.auras)) {
    if (Number(key.split(',')[0]) > to) continue;
    if (layers.some((layer) => layer.portal)) wayLost = true;
    delete state.auras[key];
  }
  state.shops = state.shops.filter((shop) => shop.row > to);

  /* A guardian that fell with the ground, or a portal that opened on tiles
     that then went, would leave no way on. It opens where the guardian
     first stood: the floor's last row, which never goes. */
  if (wayLost && final && final.row > to) openPortal(game, { row: final.row, col: final.col });
}

/* Down with the ground it stood on. Nobody's kill: an enemy takes what it
   carried with it, coins and all, and does nothing as it falls. */
function fallAway(state: GameState, entity: Entity): void {
  const isPlayer = entity.id === state.playerId;
  const { name } = entityDef(entity.defId);
  entity.hp = 0;
  entity.dead = true;
  entity.path = [];
  entity.intent = null;
  setAnimation(entity, 'die');
  if (isPlayer) state.lastHitBy = COLLAPSE;
  if (entity.faction === 'ally') record(state, { type: 'ally_fell', ally: entity.defId, row: entity.row });
  // Enemies left behind go without a word: he is rows away by then.
  if (entity.faction !== 'enemy') {
    cue(state, { type: 'fall', target: entity.id, side: entity.faction, cell: entityCell(entity), guardian: false, faded: !isPlayer });
  }
  noteNear(state, entity, `The ground goes from under ${name}.`);
}

/** The next rows to go crack. */
function crackGround(state: GameState): void {
  const { ground } = state;
  const fewest = stat(state, 'collapseRows');
  if (fewest <= 0) return;
  const behind = player(state).row - ground.edge;
  const left = floorRows(state.floor).last - LASTING_ROWS - ground.edge + 1;
  if (left <= 0) return;
  ground.cracked = Math.min(left, Math.max(fewest, Math.floor(behind * COLLAPSE_SHARE)));
  if (ground.cracked && ground.edge === floorRows(state.floor).first) note(state, 'The ground behind you is cracking.');
}

/* ------------------------------ spawning -------------------------------- */

/* Every chunk's last row is canonical — full width, trail across the
   middle — and a chunk may name guardians to stand there. One is chosen at
   random, on a stream of its own so nothing else in the seed moves (with
   one to choose from, no dice at all). On the floor's last chunk it holds
   the way down: its gate is `final`, and when it falls the portal opens on
   its tile. Anywhere else it is a sub-boss, waking and closing in the same
   way, and its fall opens nothing. A last chunk with nobody to stand there
   (none named, or all disabled) has its portal waiting from the start. */
function placeGuardians(game: Game, chunkIndex: number): void {
  const { state, world } = game;
  const row = chunkIndex * CHUNK_ROWS + CHUNK_ROWS - 1;
  if (!world.contains(row) || state.gates.some((gate) => gate.row === row)) return;
  const { floor, k } = chunkOfFloor(chunkIndex);
  const zone = ZONES[floor];
  const entry = zone?.chunks[k];
  if (!zone || !entry) return;
  const final = k === zone.chunks.length - 1;

  const guardians = entry.guardians.filter((id) => GUARDIAN_IDS.includes(id));
  if (!guardians.length && !final) return;

  const cols = Array.from({ length: world.width }, (_, col) => col)
    .filter((col) => world.walkable(row, col) && !entityAt(state, row, col));
  if (!cols.length) return;
  const onTrail = cols.filter((col) => surfaceKind(world.stackAt(row, col)) === 'trail');
  const choices = onTrail.length ? onTrail : cols;
  const col = choices[Math.floor(choices.length / 2)]!;

  // No guardian to beat: the way off the floor is open from the start.
  if (!guardians.length) {
    openPortal(game, { row, col });
    return;
  }

  const id = guardians.length === 1
    ? guardians[0]!
    : pick(createRng(hashSeed(state.seed, chunkIndex, GUARDIAN_SALT)), guardians);
  const guardian = makeEntity(id, row, col);
  guardian.facing = -1;
  guardian.reward = rollDrop(state.rng, entityDef(guardian.defId).reward);
  state.entities.push(guardian);
  state.gates.push({ row, col, guardianId: guardian.id, awake: false, final });
}

/** Salt for the stream that chooses a chunk's guardian. */
const GUARDIAN_SALT = 0x6a7d;

/** One enemy onto the floor, carrying what it rolled to drop. */
function spawnEnemy(game: Game, id: string, spot: Cell): void {
  const { state } = game;
  const enemy = makeEntity(id, spot.row, spot.col);
  enemy.facing = -1;
  enemy.reward = rollDrop(state.rng, entityDef(id).reward);
  state.entities.push(enemy);
  if (entityDef(id).unique) state.uniques.push(id);
}

/** Populate chunks the player is walking into. Deterministic: the same seed
 *  puts the same enemies in the same places. */
export function ensureSpawns(game: Game): void {
  const { state, world } = game;
  const self = player(state);
  const from = chunkIndexForRow(self.row);

  for (let index = from; index <= from + SPAWN_LOOKAHEAD; index += 1) {
    // Only the floor being played. A chunk of the next floor is left for
    // when the player gets there, not marked as spawned-with-nothing now.
    // (Asked of its last row: its first may have fallen away already.)
    if (!world.contains(index * CHUNK_ROWS + CHUNK_ROWS - 1)) continue;
    if (state.spawnedChunks.includes(index)) continue;
    state.spawnedChunks.push(index);

    const chunk = world.chunk(index);
    placeGuardians(game, index);
    placeShops(game, index);

    const candidates: Cell[] = [];
    for (let local = 0; local < CHUNK_ROWS; local += 1) {
      const row = index * CHUNK_ROWS + local;
      if (row <= self.row + 2) continue;          // never on top of the player
      for (let col = 0; col < world.width; col += 1) {
        if (world.walkable(row, col)) candidates.push({ row, col });
      }
    }
    // Who lives in this chunk of the floor. Only enabled enemies spawn: with
    // all of them on this is the chunk's own list, so the draws — and every
    // seed — come out as they always did.
    const { k } = chunkOfFloor(index);
    const entry = chunk.zone.chunks[k];
    const roster = (entry?.enemies ?? []).filter((id) => ENEMY_IDS.includes(id));
    if (!entry || !candidates.length || !roster.length) continue;

    for (let n = 0; n < entry.density; n += 1) {
      const spot = candidates[nextInt(state.rng, candidates.length)]!;
      // Not on a shop: the way in stays clear. (The draw is still made, so
      // every other spawn lands where it would have.)
      if (entityAt(state, spot.row, spot.col) || shopAt(state, spot)) continue;
      const id = pick(state.rng, roster);
      // A unique enemy that has already turned up this run is not drawn again.
      if (entityDef(id).unique && state.uniques.includes(id)) continue;
      spawnEnemy(game, id, spot);
    }
  }

  world.prune(self.row);
}

/* ------------------------------ the phases ------------------------------ */

/** Phase 1. Synchronous: it is a step between turns, not a state to wait in. */
export function beginTurn(game: Game): void {
  const { state } = game;
  state.phase = 'refresh';
  state.turn += 1;
  state.tally.turns = state.turn;
  // First of all, the ground: what was cracked goes, and if he is still on
  // it, so does he.
  dropGround(game);
  if (checkEnding(game)) return;
  // A new round: marks count down, and every tile may hit again; summons
  // with a lifetime count down too.
  ageAuras(game);
  spreadAuras(game);
  ageSummons(state);
  ageBoons(state);
  ageTrails(state);
  crackGround(state);

  const self = player(state);
  // Block from talismans replaces what was left, rather than adding to it —
  // unless it is being kept (Entrench), when it goes on top.
  self.block = (stat(state, 'keepBlock') >= 1 ? self.block : 0) + stat(state, 'blockPerRefresh');
  // Thorns last a turn, like block — and are not kept by Entrench.
  self.thorns = 0;
  self.hp = Math.min(self.maxHp, self.hp + stat(state, 'healPerRefresh'));
  state.energy = stat(state, 'maxEnergy');
  // Base speed each turn. Cards, gems and talismans raise it through the
  // stat table; discarding a card buys a step more when it runs short.
  state.movement = stat(state, 'movePerTurn');
  state.moved = 0;
  state.echo = 0;

  // Cards not played or thrown away are kept: the hand is topped up to its
  // size, not replaced, so a combo can be held until its partner arrives.
  drawCards(state, Math.max(0, stat(state, 'handSize') - state.hand.length));
  // After the refresh, so a delayed block or energy is not wiped by it.
  landLater(game);

  ensureSpawns(game);
  fire(game, 'refresh');
  // Starting the turn on a marked tile sets it off.
  triggerTile(game, self);
  watchGates(game);

  // Enemies and allies telegraph what they will do, so the player can plan
  // around it — an enemy only once its fight has begun: until then it
  // waits, and its deck waits at the top.
  for (const enemy of [...allies(state), ...enemies(state)]) {
    const intentId = engage(state, enemy) ? drawIntent(state, enemy) : null;
    enemy.intent = intentId ? { cardId: intentId, label: intentDef(intentId).name } : null;
  }

  state.phase = 'player';
  note(state, `Turn ${state.turn}.`);
  cue(state, { type: 'turn', turn: state.turn });
}

/** Phase 2 ends here; phase 3 is queued up and played out by `tick`. */
export function endPlayerPhase(game: Game): void {
  const { state } = game;
  if (state.phase !== 'player' || holding(state)) return;
  fire(game, 'playerPhaseEnd');
  state.phase = 'enemy';
  // Their turn begins: any enemy standing on a marked tile is hit by it —
  // and one that falls to it acts no more.
  for (const enemy of [...allies(state), ...enemies(state)]) triggerTile(game, enemy);
  // One queue entry per effect of each card, in order, so a stride plays
  // out before the blow that follows it lands. Allies go first.
  state.queue = [...allies(state), ...enemies(state)].flatMap((enemy) => {
    const cardId = enemy.intent?.cardId;
    if (!cardId) return [];
    return intentDef(cardId).effects.map((_, index) => ({ entityId: enemy.id, cardId, index }));
  });
}

/* Each enemy plays its deck in order, a card a turn, and loops back to the
   top — so a deck is a pattern the player can read and plan around: a
   buff, then block, then the big hit. A lost card is played once and
   skipped from then on; a deck of nothing but lost cards runs out, and
   then the creature does nothing. The card is spent as it is drawn, since
   it is shown and played that same round. */
export function drawIntent(state: GameState, enemy: Entity): string | null {
  const deck = entityDef(enemy.defId).deck;
  for (let i = 0; i < deck.length; i += 1) {
    const at = (enemy.deckAt + i) % deck.length;
    if (enemy.spent.includes(at)) continue;
    enemy.deckAt = (at + 1) % deck.length;
    if (intentDef(deck[at]!).lost) enemy.spent.push(at);
    return deck[at]!;
  }
  return null;
}

/** The cards it will play after the one it is showing, in order — for the
 *  tooltip, so a build-up can be seen coming. Draws nothing. */
export function upcomingIntents(enemy: Entity, count: number): string[] {
  const deck = entityDef(enemy.defId).deck;
  const spent = new Set(enemy.spent);
  const coming: string[] = [];
  for (let i = 0; i < deck.length && coming.length < count; i += 1) {
    const at = (enemy.deckAt + i) % deck.length;
    if (!spent.has(at)) coming.push(deck[at]!);
  }
  // A short deck loops within the preview too.
  while (coming.length && coming.length < count) coming.push(...coming.slice(0, count - coming.length));
  return coming.slice(0, count);
}

/* Is its fight beginning? A foe within ENGAGE_RADIUS, and for a guardian,
   awake. Once begun it goes on, however far the player runs. */
function engage(state: GameState, enemy: Entity): boolean {
  if (enemy.engaged) return true;
  if (enemy.faction === 'ally') return (enemy.engaged = true);
  if (asleep(state, enemy)) return false;
  const here = entityCell(enemy);
  const near = [player(state), ...allies(state)].some((foe) => !foe.dead && cellDistance(entityCell(foe), here) <= ENGAGE_RADIUS);
  return (enemy.engaged = near);
}

/* Resolve one effect of the card an enemy telegraphed. Its target is
   wherever the player stands *now*, so an `advance` earlier in the card
   is what brings a following `damage` into reach. */
function resolveEnemy(game: Game, next: QueuedAction): void {
  const { state } = game;
  const enemy = state.entities.find((item) => item.id === next.entityId);
  if (!enemy || enemy.dead) return;

  const card = intentDef(next.cardId);
  // Block is for the turn it was raised in; it falls as the enemy stirs.
  // Thorns are the same: up for a turn, gone as it acts again.
  if (next.index === 0) {
    enemy.block = 0;
    enemy.thorns = 0;
  }

  // Against whoever is nearest on the other side, chosen as each effect
  // resolves — an advance earlier in the card changes who that is. An ally
  // with nobody to fight comes back to stand by the player.
  const effect = card.effects[next.index];
  if (effect) {
    const foe = nearestFoe(state, enemy);
    const goal = foe ?? (enemy.faction === 'ally' ? player(state) : null);
    resolveEffect(game, effect, {
      actor: enemy,
      target: foe ? entityCell(foe) : null,
      range: foe ? card.range : 1,
      goal,
    });
  }
  if (next.index >= card.effects.length - 1) {
    // Played at the player's command: it draws its next card for the enemy
    // phase. Otherwise its turn is done.
    const cardId = next.commanded ? drawIntent(state, enemy) : null;
    enemy.intent = cardId ? { cardId, label: intentDef(cardId).name } : null;
  }
}

/** Returns true once the run is over, either way. */
/* ------------------------------ shops ----------------------------------- */

/** Are there cards he must choose to discard, or a card waiting on that? */
const choosing = (state: GameState): boolean => discardsDue(state) > 0 || !!state.paused;

/** Play holds while a reward is being chosen, the shop is open, cards are
 *  to be discarded, or an ally is acting at the player's command. */
const holding = (state: GameState): boolean =>
  !!state.activeReward || state.shopOpen || choosing(state) || (state.phase === 'player' && state.queue.length > 0);

/** The shop on this tile, if there is one. */
export const shopAt = (state: GameState, cell: Cell): Shop | undefined =>
  state.shops.find((shop) => shop.row === cell.row && shop.col === cell.col);

/** The shop the player is standing on — the one he trades in. */
export const currentShop = (state: GameState): Shop | undefined => shopAt(state, entityCell(player(state)));

/* A shop stands wherever the map put a shop prop (`placeProps`, from the
   zone's chunks), and opens for trade when its chunk is first reached. Its
   stock is rolled from the seed and its tile on a stream of its own, so
   nothing else about the floor moves. The gold mark under it is what the
   tile tip and the rules know it by. */
function placeShops(game: Game, chunkIndex: number): void {
  const { state, world } = game;
  for (let local = 0; local < CHUNK_ROWS; local += 1) {
    const row = chunkIndex * CHUNK_ROWS + local;
    for (let col = 0; col < world.width; col += 1) {
      if (world.propAt(row, col)?.type !== 'shop' || shopAt(state, { row, col })) continue;
      state.shops.push({ floor: state.floor, row, col, items: rollStock(state.seed, state.floor, row, col), visited: false });
      (state.auras[auraKey({ row, col })] ??= []).push({
        id: nextUid('shop'), effects: [], colour: SHOP_COLOUR, rounds: 0, ownerId: state.playerId, shop: true,
      });
    }
  }
}

/** Step into the shop: play holds until he leaves. Only in his own phase —
 *  being shoved onto it in the enemies' opens nothing. */
function openShop(game: Game): void {
  const { state } = game;
  const shop = currentShop(state);
  if (!shop || state.phase !== 'player' || state.activeReward || state.shopOpen) return;
  state.shopOpen = true;
  shop.visited = true;
  cue(state, { type: 'shop', open: true });
  note(state, 'A shop.');
}

/** Go back into the shop he is standing on. */
export function enterShop(game: Game): boolean {
  const { state } = game;
  const self = player(state);
  if (isBusy(state) || !shopAt(state, entityCell(self))) return false;
  openShop(game);
  return state.shopOpen;
}

/** What the item at this place in the shop costs now. */
export function shopPrice(state: GameState, index: number): number | null {
  const item = currentShop(state)?.items[index];
  return item ? priceOf(item, state.removalsBought) : null;
}

/* Buy one thing. A card goes on top of the draw pile and a talisman works
   at once; a gem or a removal needs a card chosen, so it queues as a
   reward and comes up once he leaves the shop. */
export function buyShopItem(game: Game, index: number): boolean {
  const { state } = game;
  const shop = currentShop(state);
  const item = shop?.items[index];
  if (!state.shopOpen || !shop || !item || item.sold) return false;
  const price = priceOf(item, state.removalsBought);
  if (state.coins < price) return false;

  state.coins -= price;
  item.sold = true;
  switch (item.kind) {
    case 'card': {
      const card = makeCard(item.id!);
      state.drawPile.push(card);
      const def = cardDef(card.defId);
      record(state, { type: 'card_collected', card: def.id, rarity: def.rarity, deckSize: wholeDeck(state).length });
      note(state, `Bought ${def.name}.`);
      break;
    }
    case 'talisman':
      state.talismans.push(item.id!);
      record(state, { type: 'talisman_collected', talisman: item.id! });
      syncStats(state);
      note(state, `Bought ${talismanDef(item.id!).name}.`);
      break;
    case 'gem':
      state.pendingRewards.push({ kind: 'gem', gemId: item.id! });
      note(state, `Bought ${gemDef(item.id!).name}.`);
      break;
    case 'removal':
      state.removalsBought += 1;
      state.pendingRewards.push({ kind: 'removal' });
      note(state, 'Paid to lighten the load.');
      break;
  }
  record(state, { type: 'shop_bought', kind: item.kind, item: item.id ?? 'removal', price, floor: state.floor });
  cue(state, { type: 'buy', kind: item.kind });
  return true;
}

/** Walk out. Anything bought that needs a card chosen comes up next. */
export function leaveShop(game: Game): boolean {
  const { state } = game;
  if (!state.shopOpen) return false;
  state.shopOpen = false;
  cue(state, { type: 'shop', open: false });
  return true;
}

/* ------------------------------ rewards --------------------------------- */

/** Bring the next won reward up for choosing. Card rewards mint their
 *  offered instances once, so the choice does not reshuffle underfoot. */
function activateNextReward(game: Game): void {
  const { state } = game;
  const reward = state.pendingRewards.shift();
  if (!reward) return;

  state.activeReward = reward.kind === 'card'
    ? { reward, offered: reward.options.map(makeCard) }
    : { reward };
  cue(state, { type: 'reward', kind: reward.kind });
}

/** Take one of the offered cards. It goes on top of the draw pile, so it
 *  is the very next card drawn. */
export function chooseCardReward(game: Game, uid: string): boolean {
  const { state } = game;
  const active = state.activeReward;
  if (!active || active.reward.kind !== 'card') return false;

  const chosen = active.offered?.find((card) => card.uid === uid);
  if (!chosen) return false;

  state.drawPile.push(chosen);
  const chosenDef = cardDef(chosen.defId);
  record(state, {
    type: 'card_collected',
    card: chosenDef.id,
    rarity: chosenDef.rarity,
    deckSize: wholeDeck(state).length,
  });
  state.activeReward = null;
  note(state, `Took ${cardDef(chosen.defId).name}.`);
  cue(state, { type: 'claim', kind: 'card' });
  return true;
}

/** Set the won gem into one card of the deck. */
export function socketGemReward(game: Game, cardUid: string): boolean {
  const { state } = game;
  const active = state.activeReward;
  if (!active || active.reward.kind !== 'gem') return false;

  const card = findCard(state, cardUid);
  if (!card) return false;
  const gems = gemsOf(card);
  if (gems.length >= GEM_SLOTS) return false;

  card.gems = [...gems, active.reward.gemId];
  record(state, { type: 'gem_collected', gem: active.reward.gemId, card: card.defId });
  cue(state, { type: 'claim', kind: 'gem' });
  state.activeReward = null;
  note(state, `Set ${gemDef(active.reward.gemId).name} into ${cardDef(card.defId).name}.`);
  return true;
}

/** Keep the won talisman. Its modifiers apply from this moment on. */
export function takeTalismanReward(game: Game): boolean {
  const { state } = game;
  const active = state.activeReward;
  if (!active || active.reward.kind !== 'talisman') return false;

  state.talismans.push(active.reward.talismanId);
  record(state, { type: 'talisman_collected', talisman: active.reward.talismanId });
  cue(state, { type: 'claim', kind: 'talisman' });
  syncStats(state);
  state.activeReward = null;
  return true;
}

/** The fewest cards a deck may be thinned to: a hand's worth. */
export const MIN_DECK = 5;

/** Take the chosen card out of the deck for good, wherever it sits. */
export function removeCardReward(game: Game, cardUid: string): boolean {
  const { state } = game;
  const active = state.activeReward;
  if (!active || active.reward.kind !== 'removal') return false;
  if (wholeDeck(state).length <= MIN_DECK) return false;
  const card = findCard(state, cardUid);
  if (!card) return false;
  const gone = (pile: CardInstance[]) => pile.filter((item) => item.uid !== cardUid);
  state.drawPile = gone(state.drawPile);
  state.hand = gone(state.hand);
  state.discardPile = gone(state.discardPile);
  record(state, { type: 'card_removed', card: card.defId, deckSize: wholeDeck(state).length });
  cue(state, { type: 'claim', kind: 'remove' });
  note(state, `Removed ${cardDef(card.defId).name} from the deck.`);
  state.activeReward = null;
  return true;
}

/** Walk away with nothing. The reward is gone, not requeued. */
export function skipReward(game: Game): boolean {
  const { state } = game;
  const active = state.activeReward;
  if (!active) return false;

  state.activeReward = null;
  note(state, `Left the ${active.reward.kind} behind.`);
  record(state, { type: 'reward_skipped', kind: active.reward.kind });
  cue(state, { type: 'claim', kind: 'skip' });
  return true;
}

/** Cards in the deck a gem could still be set into. */
export const gemTargets = (state: GameState): CardInstance[] =>
  [...state.drawPile, ...state.hand, ...state.discardPile];

function checkEnding(game: Game): boolean {
  const { state } = game;
  const self = player(state);
  if (self.hp <= 0) {
    if (state.phase !== 'defeat') {
      note(state, 'Caden falls.');
      record(state, {
        type: 'player_died',
        row: self.row,
        zone: game.world.zoneAt(self.row).id,
        killedBy: state.lastHitBy,
        turn: state.turn,
      });
      endRun(state, 'died');
    }
    state.phase = 'defeat';
    return true;
  }
  // Winning is taking the way out of the last floor: `descend`.
  return false;
}

/** The whole run in one event: every per-card count, sent once. */
function endRun(state: GameState, outcome: 'died' | 'won'): void {
  cue(state, { type: 'end', outcome });
  record(state, {
    type: 'run_ended',
    outcome,
    summary: { ...structuredClone(state.tally), deckSize: wholeDeck(state).length },
  });
}

/* Progress, recorded the first time the player stands on a row further on
   than any before it — walking back over old ground adds nothing. */
function trackProgress(game: Game): void {
  const { state, world } = game;
  const self = player(state);
  if (self.row <= state.tally.maxRow) return;

  const before = world.zoneAt(state.tally.maxRow).id;
  for (let row = state.tally.maxRow + 1; row <= self.row; row += 1) {
    const zone = world.zoneAt(row).id;
    record(state, { type: 'row_reached', row, zone });
    if (zone !== before && world.zoneAt(row - 1).id !== zone) {
      record(state, { type: 'zone_entered', zone, row });
    }
  }
}

/** Advance the clock. Drives animation and movement, and steps the enemy
 *  phase along as each enemy finishes what it is doing. */
export function tick(game: Game, dt: number): void {
  const { state } = game;
  if (state.phase === 'victory' || state.phase === 'defeat') return;

  for (const entity of state.entities) {
    const def = entityDef(entity.defId);
    advanceAnimation(entity, def.animations[entity.anim.state], dt);

    if (entity.motion) {
      entity.motion.t += entity.motion.speed * dt;
      if (entity.motion.t >= 1) {
        const left = entity.motion.from;
        entity.row = entity.motion.to.row;
        entity.col = entity.motion.to.col;
        entity.motion = null;
        // The tile just left: whatever trail it is laying marks it.
        layTrail(game, entity, left);
        cue(state, { type: 'step', target: entity.id, side: entity.faction, cell: entityCell(entity) });
        // Stepping onto a marked tile sets it off, part-way through a walk too.
        // If that killed it, it is already falling: stop the walk and leave
        // the death animation be — setting it back to idle once left the body
        // on the map for good, since the fallen are cleared when it finishes.
        triggerTile(game, entity);
        if (entity.id === state.playerId) {
          watchGates(game);
          if (!entity.dead && entity.motion === null && shopAt(state, entityCell(entity))) {
            entity.path = [];
            openShop(game);
          }
        }
        if (entity.dead) entity.path = [];
        else if (entity.path.length) startStep(entity);
        else setAnimation(entity, 'idle');
      }
    }

    const finished = entity.anim.state === 'attack' || entity.anim.state === 'ranged' || entity.anim.state === 'hurt';
    if (entity.anim.done && finished) {
      setAnimation(entity, entity.dead ? 'die' : 'idle');
    }
  }

  // Clear the fallen once they have finished falling. The player stays.
  state.entities = state.entities.filter(
    (entity) => entity.id === state.playerId || !(entity.dead && entity.anim.state === 'die' && entity.anim.done),
  );

  // He stepped onto a portal: down to the next floor, or out of the last.
  // Not before he has paid what he owes: a card that leaps and then
  // discards is settled on this floor.
  if (state.descending && !(state.phase === 'player' && choosing(state))) {
    descend(game);
    return;
  }

  trackProgress(game);
  if (checkEnding(game)) return;
  // A tile under him took the cards he was choosing among: nothing is left
  // to choose, so the card waiting on it goes on.
  if (state.phase === 'player' && state.paused && !discardsDue(state)) resumeCard(game);
  if (isBusy(state)) return;

  if (state.phase === 'enemy') {
    const next = state.queue.shift();
    if (next) resolveEnemy(game, next);
    else {
      fire(game, 'enemyPhaseEnd');
      beginTurn(game);
    }
    return;
  }

  // An ally acting at the player's command, one effect at a time.
  if (state.phase === 'player' && state.queue.length) {
    resolveEnemy(game, state.queue.shift()!);
    return;
  }

  if (state.phase !== 'player' || holding(state)) return;

  // Rewards wait for a quiet moment in the player's own phase, so nothing
  // interrupts an enemy mid-stride. They come first: claiming one is
  // something left to do, even with an empty hand.
  if (state.pendingRewards.length) {
    activateNextReward(game);
    return;
  }

  // Nothing left to spend — no cards to play, none to trade for steps, and
  // no movement banked — so the turn is over whether or not it is called.
  if (!state.hand.length && state.movement <= 0) {
    note(state, 'Nothing left to spend.');
    endPlayerPhase(game);
  }
}

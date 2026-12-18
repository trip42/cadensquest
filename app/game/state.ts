/* Game state: one plain object, no framework, no DOM.

   Everything needed to resume a run lives here, and everything here is
   serialisable — the map is not stored, only the seed it grew from. */

import type { Shop } from "./shop";
import { cardDef, STARTING_DECK } from "./cards/definitions";
import type { CardInstance } from "./cards/types";
import type { SeqCue } from "./cues";
import { entityDef } from "./entities/definitions";
import type { Entity } from "./entities/types";
import { floorRows, START_ROW, surfaceKind } from "./map/tiles";
import { World } from "./map/world";
import { createRng, type Rng, shuffle } from "./rng";
import type { Effect, AuraEffect, TileEffect } from "./effects";
import { emptyTally, type GameEvent, record, type RunTally } from "./telemetry";
import type { Reward } from "./rewards";
import { resolveStat, type StatKey, type StatModifier } from "./stats";
import { talismanModifiers } from "./talismans";

export type Phase = "refresh" | "player" | "enemy" | "victory" | "defeat";

/** A reward being chosen right now. Play is suspended until it resolves. */
export interface ActiveReward {
  reward: Reward;
  /** Card rewards keep their offered instances, so the choice is stable. */
  offered?: CardInstance[];
}

/* Each enemy takes two turns in the enemy phase: it moves, and then it acts.
   They are queued separately so the move plays out on screen before the
   attack lands — `tick` only takes the next entry once nothing is moving. */
/** A zone boundary held by its guardian. Nothing past `row` can be entered
 *  while that guardian stands. */
/** One mark on a tile: what it does to whoever is on it, how it looks, and
 *  how many rounds it has left. Several can sit on one tile. */
export interface AuraLayer {
  id: string;
  effects: TileEffect[];
  /** Once as a creature arrives, and once as it leaves (or the mark goes
   *  from under it). */
  enter?: TileEffect[];
  exit?: TileEffect[];
  /** Who has had the `enter` and is owed the `exit`, by entity id. */
  inside?: string[];
  colour: string;
  rounds: number;
  /** Its aura type (`game/auras.ts`): what it is, how it looks, and
   *  whether it counts as fire. None for a portal or a shop. */
  type?: string;
  /** Who marked it, so a death by fire is credited to them. */
  ownerId: string;
  /** A way off the floor rather than a hazard: `down` to the next floor,
   *  `out` of the last one, ending the run. Portals never run out, and take
   *  only the player. */
  portal?: 'down' | 'out';
  /** A floor's shop: step on to trade. Never runs out; takes only the
   *  player, and only in his own phase. */
  shop?: true;
}

/** Effects waiting to land on whoever played them: a Later, with its
 *  amounts already fixed. */
export interface LaterEntry {
  id: string;
  actorId: string;
  /** The turn it goes off, as that turn begins. */
  due: number;
  /** What lands then, every amount a number: verbs on itself, or a summon,
   *  mark, burst, boon, trail or Later played with no aim. */
  effects: Effect[];
}

/** A stat raised for a few rounds: a boon, with its amount fixed. It is a
 *  stat modifier like a talisman's, for as long as it has rounds left. */
export interface Boon extends StatModifier {
  id: string;
  /** Rounds left, counting this one. It goes as a round begins with none. */
  rounds: number;
}

/** Tiles left behind being marked, for a few rounds: a trail, with its
 *  mark's amounts fixed. */
export interface Trail {
  id: string;
  actorId: string;
  /** Rounds left, counting this one. It goes as a round begins with none. */
  rounds: number;
  mark: AuraEffect;
}

/** A floor's guardian, standing on its last row. The portal off the floor
 *  opens where it falls. */
export interface Gate {
  row: number;
  /** Where on that row it first stood. If the way down is lost with the
   *  ground, it opens here instead. */
  col: number;
  guardianId: string;
  /** A guardian keeps its post until it wakes: when the player comes within
   *  `GUARDIAN_WAKE_ROWS` of the end of the floor, or something hits or
   *  shoves it. Awake, it closes in like anything else. */
  awake: boolean;
  /** Holds the floor's last chunk: its fall opens the way down. A guardian
   *  of any other chunk is a sub-boss, and its fall opens nothing. */
  final: boolean;
}

/** How far the floor has collapsed. It goes from its back edge, some rows
 *  each turn: they crack, and fall as the next turn begins with whoever is
 *  still on them. */
export interface Ground {
  /** The first row still there. */
  edge: number;
  /** How many rows from the edge are cracked: the next to fall. */
  cracked: number;
  /** Turns begun on this floor. */
  turns: number;
}

/** One effect of an enemy's card, waiting its turn in the enemy phase. */
export interface QueuedAction {
  entityId: string;
  cardId: string;
  /** Which of the card's effects this is. */
  index: number;
  /** Played now, in the player's phase, at his command: the ally draws
   *  another card once it is done. */
  commanded?: true;
}

/** A card part-way through, waiting while the player chooses cards to
 *  discard: the effects still to come, and how it was played. */
export interface PausedCard {
  effects: Effect[];
  target: { row: number; col: number } | null;
  range: number;
  x: number;
  damageMul: number;
  blockMul: number;
}

export interface GameState {
  seed: number;
  turn: number;
  phase: Phase;
  rng: Rng;

  playerId: string;
  entities: Entity[];

  energy: number;
  /** Earned by discarding cards; there is no allowance each turn. */
  movement: number;
  /** Tiles walked this turn — momentum, for cards that read it. */
  moved: number;
  /** Cards still to come this turn that happen twice: Echo. */
  echo: number;

  hand: CardInstance[];
  drawPile: CardInstance[];
  discardPile: CardInstance[];
  /** Cards the player has been made to discard and has yet to choose. Read
   *  it through `discardsDue`, which knows how many he holds. Play holds
   *  until they are chosen (`discardChosen`). */
  mustDiscard: number;
  /** The card whose Discard that was, its later effects waiting on it. */
  paused: PausedCard | null;

  /** Treasures held, in the order they were won. */
  talismans: string[];
  /** Rewards won but not yet chosen, oldest first. */
  pendingRewards: Reward[];
  /** The one being chosen now, if any. */
  activeReward: ActiveReward | null;

  /** Dropped by enemies as they fall, spent in shops. */
  coins: number;
  /** This floor's shops, each added as its chunk is first reached. */
  shops: Shop[];
  /** The player is standing in the shop, trading: play holds, as for a
   *  reward. */
  shopOpen: boolean;
  /** Removals bought this run: each one costs more. */
  removalsBought: number;

  /** Chunks that have already had their enemies placed. */
  spawnedChunks: number[];
  /** Unique enemies that have spawned this run: none of them spawns again. */
  uniques: string[];
  /** Zone crossings and who holds them. */
  gates: Gate[];
  /** Marked tiles, by `row,col`. */
  auras: Record<string, AuraLayer[]>;
  /** When each entity was last hit by each tile — `entityId@row,col` to the
   *  turn — so a tile hits at most once per round. */
  auraHits: Record<string, number>;
  /** What just happened, for the screen and the speakers — the recent
   *  cues, and the number of the latest. Nothing in the rules reads them. */
  cues: SeqCue[];
  cueSeq: number;
  /** Delayed effects still to land, soonest first. */
  later: LaterEntry[];
  /** The player's stats raised for a few rounds. */
  boons: Boon[];
  /** Whoever is marking the tiles they leave, and with what. */
  trails: Trail[];
  /** The floor the player is on — the index of its zone. Only its rows
   *  exist; the portal at its end leads to the next, and out of the last
   *  one wins the run. */
  floor: number;
  /** How much of that floor has fallen away behind him. */
  ground: Ground;
  /** Set when the player steps onto a portal; `tick` takes him down. */
  descending: boolean;

  queue: QueuedAction[];
  log: string[];

  /** Events not yet handed to analytics. The store drains this. */
  events: GameEvent[];
  /** Totals for the whole run, sent once when it ends. */
  tally: RunTally;
  /** Who last hurt the player, so a death can say what did it. */
  lastHitBy: string | null;
}

export interface Game {
  state: GameState;
  /** Derived from the seed, so it is deliberately not part of the state. */
  world: World;
}

let uidCounter = 0;
export const nextUid = (prefix: string): string =>
  `${prefix}${(uidCounter += 1)}`;
/** Tests want a clean slate. */
export const resetUids = (): void => {
  uidCounter = 0;
};

export function makeEntity(defId: string, row: number, col: number): Entity {
  const def = entityDef(defId);
  return {
    id: nextUid(`${defId}_`),
    defId,
    faction: def.faction,
    row,
    col,
    hp: def.maxHp,
    maxHp: def.maxHp,
    block: 0,
    thorns: 0,
    power: 0,
    facing: 1,
    anim: { state: "idle", frame: 0, elapsed: 0, done: false },
    motion: null,
    path: [],
    intent: null,
    deckAt: 0,
    spent: [],
    engaged: false,
    reward: null,
    dead: false,
    summonedBy: null,
    expires: null,
  };
}

export const makeCard = (defId: string): CardInstance => ({
  uid: nextUid("c"),
  defId,
  gems: [],
});

/** Where the player arrives on a floor: a few rows in rather than right on
 *  the edge, on the trail where there is one. */
export function arrivalOn(world: World, floor: number): { row: number; col: number } {
  const row = floorRows(floor).first + START_ROW;
  let col = Math.floor(world.width / 2);
  const walkable: number[] = [];
  for (let c = 0; c < world.width; c += 1) {
    if (world.walkable(row, c)) walkable.push(c);
  }
  if (walkable.length) {
    // Prefer the trail itself; fall back to any footing on the row.
    const onTrail = walkable.filter((c) => surfaceKind(world.stackAt(row, c)) === "trail");
    const choices = onTrail.length ? onTrail : walkable;
    col = choices[Math.floor(choices.length / 2)]!;
  }
  return { row, col };
}

/** A floor just arrived on: all of it there, and none of it cracked. */
export const freshGround = (edge: number): Ground => ({ edge, cracked: 0, turns: 0 });

/** Is this row about to fall, as the next turn begins? */
export const isCracked = (state: GameState, row: number): boolean =>
  row >= state.ground.edge && row < state.ground.edge + state.ground.cracked;

export function createGame(seed: number): Game {
  const world = new World(seed);
  const rng = createRng(seed ^ 0x9e3779b9);

  // A run starts on the first floor, and only that floor exists.
  const { first, last } = floorRows(0);
  world.setBounds(first, last);
  const start = arrivalOn(world, 0);

  const self = makeEntity("caden", start.row, start.col);
  self.maxHp = resolveStat("maxHp", []);
  self.hp = self.maxHp;

  const state: GameState = {
    seed,
    turn: 0,
    phase: "refresh",
    rng,
    playerId: self.id,
    entities: [self],
    energy: 0,
    movement: 0,
    moved: 0,
    echo: 0,
    hand: [],
    drawPile: shuffle(rng, STARTING_DECK.map(makeCard)),
    discardPile: [],
    mustDiscard: 0,
    paused: null,
    talismans: [],
    pendingRewards: [],
    activeReward: null,
    coins: 0,
    shops: [],
    shopOpen: false,
    removalsBought: 0,
    spawnedChunks: [],
    uniques: [],
    gates: [],
    auras: {},
    auraHits: {},
    cues: [],
    cueSeq: 0,
    later: [],
    boons: [],
    trails: [],
    floor: 0,
    ground: freshGround(first),
    descending: false,
    queue: [],
    log: [],
    events: [],
    tally: emptyTally(self.row),
    lastHitBy: null,
  };

  record(state, { type: "run_started", seed, startRow: self.row });
  return { state, world };
}

/* ------------------------------ stats --------------------------------- */

/* Nothing reads a raw constant. Every number the run is built from comes
   through here, so a talisman changes it without anything else knowing. */

export const modifiersOf = (state: GameState): StatModifier[] =>
  [...talismanModifiers(state.talismans), ...state.boons];

export const stat = (state: GameState, key: StatKey, aura?: string): number =>
  resolveStat(key, modifiersOf(state), aura);

/** Keep derived pools in step after the talismans change. Raising maximum
 *  health hands over the difference rather than leaving a dent. */
export function syncStats(state: GameState): void {
  const self = player(state);
  const max = stat(state, "maxHp");
  if (max === self.maxHp) return;
  const gained = max - self.maxHp;
  self.maxHp = max;
  self.hp = Math.max(1, Math.min(max, self.hp + Math.max(0, gained)));
}

/** Every card the player owns, wherever it currently sits. */
export const wholeDeck = (state: GameState): CardInstance[] => [
  ...state.drawPile,
  ...state.hand,
  ...state.discardPile,
];

export const findCard = (
  state: GameState,
  uid: string,
): CardInstance | undefined =>
  wholeDeck(state).find((card) => card.uid === uid);

export const gemsOf = (card: CardInstance): string[] => card.gems ?? [];

/* ------------------------------ lookups ------------------------------- */

/** How many cards the player must choose to discard now: what he owes, or
 *  all he holds if that is fewer. */
export const discardsDue = (state: GameState): number =>
  Math.min(state.mustDiscard, state.hand.length);

export const player = (state: GameState): Entity =>
  state.entities.find((entity) => entity.id === state.playerId)!;

export const entityAt = (
  state: GameState,
  row: number,
  col: number,
): Entity | undefined =>
  state.entities.find(
    (entity) => !entity.dead && entity.row === row && entity.col === col,
  );

export const enemies = (state: GameState): Entity[] =>
  state.entities.filter((entity) => entity.faction === "enemy" && !entity.dead);

/** Creatures fighting on the player's side: tamed, or summoned. */
export const allies = (state: GameState): Entity[] =>
  state.entities.filter((entity) => entity.faction === "ally" && !entity.dead);

export const handCard = (
  state: GameState,
  uid: string,
): CardInstance | undefined => state.hand.find((card) => card.uid === uid);

export const describeCard = (card: CardInstance) => cardDef(card.defId);

export function note(state: GameState, line: string): void {
  state.log.push(line);
  if (state.log.length > 60) state.log.shift();
}

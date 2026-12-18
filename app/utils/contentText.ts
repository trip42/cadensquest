/* Rules text written from a card's effects, for the content editor's
   "Write it from the effects". Plain sentences in the house style — "Deal 6
   damage to an adjacent enemy.", "Closes up to 3 and bites for 3." — as a
   starting point the designer can reword. The game never reads this; it
   shows whatever `text` says. */

import type { EffectData } from '~/game/content';
import type { Targeting } from '~/game/cards/types';

type SimpleData = Exclude<
  EffectData, { kind: 'aura' } | { kind: 'summon' } | { kind: 'area' } | { kind: 'later' } | { kind: 'boon' } | { kind: 'trail' }
>;
type BoonData = Extract<EffectData, { kind: 'boon' }>;

/* What a boon does, said to the player: "for 2 rounds, every fire deals 2
   more damage" — an aura stat in its aura's own name. The stats cards raise
   most have their own wording; the rest read as the stat table names them. */
function boonPhrase(effect: BoonData): string {
  const rounds = describeAmount(effect.rounds as Amount);
  const add = effect.add === undefined ? null : describeAmount(effect.add as Amount, 'your');
  const scaled = effect.add !== undefined && isScaled(effect.add as Amount);
  const times = effect.mul === 2 ? 'double' : effect.mul === 3 ? 'triple' : `${effect.mul}×`;
  const what: string[] = [];
  const aura = auraNameOf(effect.aura);
  switch (effect.stat) {
    case 'auraDamage':
      if (add) what.push(scaled ? `every ${aura} deals extra damage equal to ${add}` : `every ${aura} deals ${add} more damage`);
      if (effect.mul) what.push(`every ${aura}'s damage is multiplied by ${effect.mul}`);
      break;
    case 'auraMultiplier':
      if (effect.mul) what.push(`every ${aura} deals ${times} damage`);
      break;
    case 'auraRounds':
      if (add) what.push(`every ${aura} laid lasts ${add} more round${add === '1' ? '' : 's'}`);
      break;
    case 'auraWard':
      if (add) what.push(`${aura} does not hurt you`);
      break;
    case 'slamDamage':
      if (add) what.push(`knockback slams deal ${add} more`);
      if (effect.mul) what.push(effect.mul === 2 ? 'knockback slams hit twice as hard' : `knockback slams deal ${times} damage`);
      break;
    default:
      if (add) what.push(`gain ${add} ${statName(effect.stat, effect.aura)}`);
      if (effect.mul) what.push(`your ${statName(effect.stat, effect.aura)} is ×${effect.mul}`);
  }
  return `for ${rounds} round${rounds === '1' ? '' : 's'}, ${what.join(' and ')}`;
}
type LaterData = Extract<EffectData, { kind: 'later' }>;
type AreaData = Extract<EffectData, { kind: 'area' }>;

/** Who a burst catches, and the verb that goes with them. "everyone within
 *  1 takes", "every foe within 1 takes", "whoever is there takes". */
function caughtPhrase(effect: AreaData, owner: string): string {
  const reach = effect.radius === 0 ? '' : ` within ${effect.radius}`;
  const who = effect.affects === 'foes'
    ? `every foe${reach || ' there'}`
    : effect.affects === 'friends'
      ? `each of ${owner} side${reach || ' there'}`
      : effect.radius === 0 ? 'whoever is there' : `everyone${reach}`;
  return `${who} ${burstPhrase(effect.effects, owner)}`;
}

/* What each creature a burst catches gets. Power given and a Later taking
   exactly as much back reads as what it is: "deals 2 more damage for 2
   rounds". */
function burstPhrase(effects: AreaData['effects'], owner: string): string {
  const taken = new Set<number>();
  const parts = effects.map((inner, i) => {
    if (taken.has(i)) return '';
    // Each one caught takes the Later on itself: third person, like an enemy's.
    if (inner.kind === 'later') return `${whenPhrase(inner.rounds as Amount)}, ${inner.effects.map((later) => enemyLaterPart(later, byId, owner)).join(' and ')}`;
    if (inner.kind === 'power') {
      const back = effects.findIndex((later, j) => j > i && later.kind === 'later' && later.effects.length === 1
        && later.effects[0]!.kind === 'losePower' && JSON.stringify(later.effects[0]!.amount) === JSON.stringify(inner.amount));
      if (back >= 0) {
        taken.add(back);
        const rounds = describeAmount((effects[back] as LaterData).rounds as Amount);
        return `deals ${describeAmount(inner.amount as Amount, owner)} more damage for ${rounds} round${rounds === '1' ? '' : 's'}`;
      }
    }
    return tilePhrase([inner as SimpleData], owner);
  });
  return parts.filter(Boolean).join(' and ');
}
type SummonData = Extract<EffectData, { kind: 'summon' }>;

/** A creature's name for the text, from its id when no better name is known. */
export type NameOf = (id: string) => string;
const byId: NameOf = (id) => id.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** "a Wolf", "an Owl". */
const article = (name: string) => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;

/** "a Wolf with 10 health for 3 rounds". */
function summonedPhrase(effect: SummonData, nameOf: NameOf, where = ''): string {
  const health = describeAmount(effect.amount as Amount);
  const rounds = effect.rounds === undefined ? '' : ` for ${describeAmount(effect.rounds as Amount)} round${describeAmount(effect.rounds as Amount) === '1' ? '' : 's'}`;
  return `${article(nameOf(effect.entity))}${where} with ${health} health${rounds}`;
}
type AuraData = Extract<EffectData, { kind: 'aura' }>;
import { type Amount, auraNameOf, describeAmount, EFFECT_INFO, isScaled } from '~/game/effects';
import { statName } from '~/game/stats';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What is discarded: "a card", "2 cards", "a card at random", "cards equal
 *  to your power". */
function discarded(effect: SimpleData | AuraData['effects'][number], owner = 'your'): string {
  const amount = effect.amount as Amount;
  const n = describeAmount(amount, owner);
  const what = isScaled(amount) && amount.of !== 'x' ? `cards equal to ${n}` : n === '1' ? 'a card' : `${n} cards`;
  return `${what}${effect.random ? ' at random' : ''}`;
}

/** "all your block" reads better than "block equal to your block". */
const isAllOf = (amount: Amount, of: string) =>
  isScaled(amount) && amount.of === of && (amount.times ?? 1) === 1 && !amount.plus;

/** What a marked tile does, said of whoever is on it: "takes 3 damage and
 *  gains 2 block". */
function tilePhrase(tiles: AuraData['effects'], owner: string): string {
  return tiles.map((tile) => {
    const n = describeAmount(tile.amount as Amount, owner);
    switch (tile.kind) {
      case 'damage': return `takes ${n} damage`;
      case 'block': return `gains ${n} block`;
      case 'loseBlock': return `loses ${n} block`;
      case 'thorns': return `gains ${n} thorns`;
      case 'heal': return `heals ${n}`;
      case 'power': return `gains ${n} power`;
      case 'losePower': return isAllOf(tile.amount as Amount, 'power') ? `loses all ${owner} power` : `loses ${n} power`;
      case 'energy': return `gains ${n} energy`;
      case 'draw': return `draws ${n}`;
      case 'discard': return `discards ${discarded(tile, owner)}`;
      case 'movement': return `gains ${n} movement`;
      default: return `${tile.kind} ${n}`;
    }
  }).join(' and ');
}

/* What a mark does, in all its parts: to whoever is on it, as it arrives,
   as it leaves. Power on entering taken back on leaving reads as what it
   is: "whoever stands on it deals 1 more damage". */
function markPhrase(effect: AuraData, owner: string): string {
  const { enter = [], exit = [] } = effect;
  const [gain] = enter;
  const [loss] = exit;
  const standing = enter.length === 1 && exit.length === 1 && gain!.kind === 'power' && loss!.kind === 'losePower'
    && JSON.stringify(gain!.amount) === JSON.stringify(loss!.amount);
  const parts = [
    effect.effects.length ? `whoever is on it ${tilePhrase(effect.effects, owner)}` : '',
    standing
      ? `whoever stands on it deals ${describeAmount(gain!.amount as Amount, owner)} more damage`
      : [
        enter.length ? `whoever arrives ${tilePhrase(enter, owner)}` : '',
        exit.length ? `whoever leaves ${tilePhrase(exit, owner)}` : '',
      ].filter(Boolean).join(' and '),
  ].filter(Boolean);
  return parts.join(' and ');
}

/** "for 3 rounds", "for X rounds", "for 1 round". */
function roundsPhrase(effect: AuraData): string {
  const n = describeAmount(effect.rounds as Amount);
  return `for ${n} round${n === '1' ? '' : 's'}`;
}

/** Which tile a card marks, from how it targets. */
function wherePhrase(targeting: Targeting | undefined, range: number): string {
  if (targeting === 'enemy') return range <= 1 ? "an adjacent enemy's tile" : `an enemy's tile within ${range}`;
  if (targeting === 'cell') return range <= 1 ? 'an adjacent tile' : `a tile within ${range}`;
  return 'your tile';
}

/* Tame and Mend are about a particular creature, so they read from the
   targeting: "tame an enemy within 2 with 8 health or less", then "heal it
   5" for the one just tamed, or "heal an ally within 3 5" on its own. */
function creaturePhrase(effect: SimpleData, range: number, targeting: Targeting | undefined, afterTame: boolean): string {
  const n = describeAmount(effect.amount as Amount);
  const within = (who: string) => (range <= 1 ? `an adjacent ${who}` : `an ${who} within ${range}`);
  if (effect.kind === 'tame') return `tame ${within('enemy')} with ${n} health or less`;
  const whom = afterTame ? 'it' : targeting === 'ally' ? within('ally') : 'the target';
  if (isScaled(effect.amount as Amount)) return `heal ${whom} equal to ${n}`;
  return afterTame ? `heal it ${n}` : `heal ${whom} for ${n}`;
}

/* Knockback and pull move the creature the card is aimed at; once a card
   has named it — hit it, tamed it, moved it — later effects say "it". */
const NAMES_TARGET = new Set(['damage', 'tame', 'push', 'pull']);

function movePhrase(effect: SimpleData, range: number, mentioned: boolean): string {
  const n = describeAmount(effect.amount as Amount, 'your');
  const scaled = isScaled(effect.amount as Amount) && (effect.amount as { of: string }).of !== 'x';
  const who = mentioned ? 'it' : range <= 1 ? 'an adjacent enemy' : `an enemy within ${range}`;
  if (effect.kind === 'push') return scaled ? `knock ${who} back tiles equal to ${n}` : `knock ${who} back ${n}`;
  return scaled ? `pull ${who} closer by ${n}` : `pull ${who} up to ${n} closer`;
}

/** "in 2 rounds", "in X rounds", "next round". */
function whenPhrase(rounds: Amount): string {
  const n = describeAmount(rounds);
  return n === '1' ? 'next round' : `in ${n} rounds`;
}

/** What a Later does, said to the player: "in 2 rounds, lose 2 power".
 *  Anything but a verb on yourself is said as a card aimed at your own
 *  tile would say it: "summon a Bug", "burst around you". */
function laterPhrase(effect: LaterData, nameOf: NameOf = byId): string {
  const what = effect.effects.map((inner) => {
    if (!('amount' in inner) || inner.kind === 'summon' || !EFFECT_INFO[inner.kind].tile) {
      return playerPhrase(inner, 0, 'self', false, nameOf);
    }
    const n = describeAmount(inner.amount as Amount, 'your');
    switch (inner.kind) {
      case 'damage': return `take ${n} damage`;
      case 'block': return `gain ${n} block`;
      case 'loseBlock': return `lose ${n} block`;
      case 'thorns': return `gain ${n} thorns`;
      case 'heal': return `heal ${n}`;
      case 'power': return `gain ${n} power`;
      case 'losePower': return isAllOf(inner.amount as Amount, 'power') ? 'lose all your power' : `lose ${n} power`;
      case 'energy': return `gain ${n} energy`;
      case 'draw': return `draw ${n}`;
      case 'discard': return `discard ${discarded(inner)}`;
      case 'movement': return `gain ${n} steps`;
      default: return `${inner.kind} ${n}`;
    }
  });
  return `${whenPhrase(effect.rounds as Amount)}, ${what.join(' and ')}`;
}

function playerPhrase(
  effect: EffectData, range: number, targeting?: Targeting, afterTame = false, nameOf: NameOf = byId, mentioned = false,
): string {
  if (effect.kind === 'later') return laterPhrase(effect, nameOf);
  if (effect.kind === 'boon') return boonPhrase(effect);
  if (effect.kind === 'trail') {
    const rounds = describeAmount(effect.rounds as Amount);
    return `for ${rounds} round${rounds === '1' ? '' : 's'}, every tile you leave is marked ${roundsPhrase(effect.mark)}: ${markPhrase(effect.mark, 'your')}`;
  }
  if (effect.kind === 'push' || effect.kind === 'pull') return movePhrase(effect, range, mentioned);
  // After a pull or knockback the creature has moved: name it, not a tile.
  if (effect.kind === 'damage' && mentioned) {
    return simplePlayerPhrase(effect, range).replace(/to (an adjacent enemy|an enemy within \d+)$/, 'to it');
  }
  if (effect.kind === 'summon') {
    const where = targeting === 'cell' ? (range <= 1 ? ' onto an adjacent tile' : ` onto a tile within ${range}`) : '';
    return `summon ${summonedPhrase(effect, nameOf, where)}`;
  }
  if (effect.kind === 'tame' || effect.kind === 'mend') return creaturePhrase(effect, range, targeting, afterTame);
  if (effect.kind === 'aura') {
    const area = effect.radius ? ` and every tile within ${effect.radius} of it` : '';
    return `mark ${wherePhrase(targeting, range)}${area}: ${roundsPhrase(effect)}, ${markPhrase(effect, 'your')}`;
  }
  if (effect.kind === 'area') {
    const at = targeting === 'self' || targeting === 'none' ? 'around you' : `at ${wherePhrase(targeting, range)}`;
    return `burst ${at}: ${caughtPhrase(effect, 'your')}`;
  }
  return simplePlayerPhrase(effect, range);
}

function simplePlayerPhrase(effect: SimpleData, range: number): string {
  const amount = effect.amount as Amount;
  if (effect.kind === 'discard') return `discard ${discarded(effect)}`;
  const target = range <= 1 ? 'an adjacent enemy' : `an enemy within ${range}`;
  // X reads like a number, the way cards print it: "Deal X damage".
  if (isScaled(amount) && amount.of === 'x') {
    const n = describeAmount(amount);
    switch (effect.kind) {
      case 'damage': return `deal ${n} damage to ${target}`;
      case 'block': return `gain ${n} block`;
      case 'loseBlock': return `lose ${n} block`;
      case 'thorns': return `gain ${n} thorns`;
      case 'heal': return `heal ${n}`;
      case 'power': return `deal ${n} more damage for the rest of the run`;
      case 'movement': return `gain ${n} steps`;
      case 'energy': return `gain ${n} energy`;
      case 'draw': return `draw ${n} cards`;
      case 'step': return `leap to a cell within ${range}`;
      case 'command': return range <= 1 ? 'an adjacent ally plays its card now' : `an ally within ${range} plays its card now`;
      case 'prolong': return `every ${auraNameOf(effect.aura)} lasts ${n} rounds longer`;
      case 'echo': return `the next ${n} cards you play this turn each happen twice`;
      case 'pulse': return `every ${auraNameOf(effect.aura)} pulses, hitting whoever stands in one again for ${n} more`;
      default: return `${effect.kind} ${n}`;
    }
  }
  if (isScaled(amount)) {
    const n = describeAmount(amount, 'your');
    switch (effect.kind) {
      case 'damage': return `deal damage equal to ${n} to ${target}`;
      case 'block': return `gain block equal to ${n}`;
      case 'loseBlock': return isAllOf(amount, 'block') ? 'lose all your block' : `lose block equal to ${n}`;
      case 'thorns': return `gain thorns equal to ${n}`;
      case 'heal': return `heal equal to ${n}`;
      case 'power': return `deal extra damage equal to ${n} for the rest of the run`;
      case 'movement': return `gain steps equal to ${n}`;
      case 'energy': return `gain energy equal to ${n}`;
      case 'draw': return `draw cards equal to ${n}`;
      case 'step': return `leap to a cell within ${range}`;
      case 'command': return range <= 1 ? 'an adjacent ally plays its card now' : `an ally within ${range} plays its card now`;
      case 'prolong': return `every ${auraNameOf(effect.aura)} lasts longer by rounds equal to ${n}`;
      case 'echo': return `the next cards you play this turn happen twice, as many as ${n}`;
      case 'pulse': return `every ${auraNameOf(effect.aura)} pulses, hitting whoever stands in one again for ${n} more`;
      default: return `${effect.kind} ${n}`;
    }
  }
  const n = amount;
  switch (effect.kind) {
    case 'damage': return `deal ${n} damage to ${target}`;
    case 'block': return `gain ${n} block`;
    case 'loseBlock': return `lose ${n} block`;
    case 'thorns': return `gain ${n} thorns`;
    case 'heal': return `heal ${n}`;
    case 'power': return `deal ${n} more damage for the rest of the run`;
    case 'movement': return `gain ${plural(n, 'step')}`;
    case 'energy': return `gain ${n} energy`;
    case 'draw': return n === 1 ? 'draw a card' : `draw ${n} cards`;
    case 'step': return `leap to a cell within ${range}`;
    case 'command': return range <= 1 ? 'an adjacent ally plays its card now' : `an ally within ${range} plays its card now`;
    case 'prolong': return `every ${auraNameOf(effect.aura)} lasts ${plural(n, 'round')} longer`;
    case 'echo': return n === 1 ? 'the next card you play this turn happens twice' : `the next ${n} cards you play this turn each happen twice`;
    case 'pulse': return n ? `every ${auraNameOf(effect.aura)} pulses, hitting whoever stands in one again for ${n} more` : `every ${auraNameOf(effect.aura)} pulses, hitting whoever stands in one again now`;
    default: return `${effect.kind} ${n}`;
  }
}

/* One thing an enemy's Later does as it lands, aimed at nothing: on itself,
   beside it, under it or around it. */
function enemyLaterPart(inner: EffectData, nameOf: NameOf, owner = 'its'): string {
  if (inner.kind === 'summon') return `calls ${summonedPhrase(inner, nameOf)}`;
  if (inner.kind === 'aura') {
    const area = inner.radius ? ` and every tile within ${inner.radius} of it` : '';
    return `marks its own tile${area} ${roundsPhrase(inner)}: ${markPhrase(inner, 'its')}`;
  }
  if (inner.kind === 'area') return `bursts around itself: ${caughtPhrase(inner, 'its')}`;
  if ('amount' in inner && EFFECT_INFO[inner.kind].tile) return tilePhrase([inner], owner);
  return enemyPhrase(inner, 0, nameOf);
}

function enemyPhrase(effect: EffectData, range: number, nameOf: NameOf = byId): string {
  if (effect.kind === 'summon') return `calls ${summonedPhrase(effect, nameOf)}`;
  if (effect.kind === 'aura') {
    // Neutral, not "your tile": a tamed creature plays this card too.
    const area = effect.radius ? ` and every tile within ${effect.radius} of it` : '';
    return `marks its target's tile${area} ${roundsPhrase(effect)}: ${markPhrase(effect, 'its')}`;
  }
  if (effect.kind === 'area') return `bursts at its target's tile: ${caughtPhrase(effect, 'its')}`;
  if (effect.kind === 'later') return `${whenPhrase(effect.rounds as Amount)}, ${effect.effects.map((inner) => enemyLaterPart(inner, nameOf)).join(' and ')}`;
  // An enemy has no stats to raise; the validator warns.
  if (effect.kind === 'boon') return 'does nothing';
  if (effect.kind === 'trail') {
    const rounds = describeAmount(effect.rounds as Amount);
    return `for ${rounds} round${rounds === '1' ? '' : 's'}, marks every tile it leaves ${roundsPhrase(effect.mark)}: ${markPhrase(effect.mark, 'its')}`;
  }
  const amount = effect.amount as Amount;
  const n = describeAmount(amount, 'its');
  const scaled = isScaled(amount);
  switch (effect.kind) {
    case 'advance': return `closes up to ${n}`;
    case 'damage': {
      const hit = scaled ? `hits for ${n}` : range <= 1 ? `bites for ${n}` : `hits for ${n}`;
      return range <= 1 ? hit : `${hit} from up to ${range} away`;
    }
    case 'block': return scaled ? `gains block equal to ${n}` : `gains ${n} block`;
    case 'loseBlock': return isAllOf(amount, 'block') ? 'drops its guard' : scaled ? `loses block equal to ${n}` : `loses ${n} block`;
    case 'thorns': return scaled ? `gains thorns equal to ${n}` : `gains ${n} thorns`;
    case 'heal': return scaled ? `heals equal to ${n}` : `heals ${n}`;
    case 'power': return scaled ? `grows stronger by ${n}` : `grows ${n} stronger`;
    case 'losePower': return isAllOf(amount, 'power') ? 'loses all its power' : `loses ${n} power`;
    case 'push': return `knocks its target back ${n}`;
    case 'pull': return `drags its target up to ${n} closer`;
    case 'prolong': return `makes every ${auraNameOf(effect.aura)} last ${n} rounds longer`;
    case 'pulse': return `makes every ${auraNameOf(effect.aura)} pulse${scaled || n !== '0' ? `, ${n} harder` : ''}`;
    default: return `${effect.kind} ${n}`;
  }
}

function sentence(phrases: string[]): string {
  if (!phrases.length) return '';
  const joined = phrases.length === 1
    ? phrases[0]!
    : `${phrases.slice(0, -1).join(', ')} and ${phrases.at(-1)}`;
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

/* A card that gives power now and a Later that takes exactly as much back,
   and nothing else in the Later, is power for a while: say so. */
function lastingPower(effects: EffectData[]): { gain: number; later: number; amount: string; rounds: string } | null {
  const gain = effects.findIndex((effect) => effect.kind === 'power');
  const later = effects.findIndex((effect) => effect.kind === 'later');
  if (gain < 0 || later < gain) return null;
  const given = effects[gain] as SimpleData;
  const back = effects[later] as LaterData;
  if (back.effects.length !== 1 || back.effects[0]!.kind !== 'losePower') return null;
  const amount = describeAmount(given.amount as Amount);
  if (describeAmount(back.effects[0]!.amount as Amount) !== amount) return null;
  return { gain, later, amount, rounds: describeAmount(back.rounds as Amount) };
}

export function writeCardText(
  effects: EffectData[], range: number, side: 'player' | 'enemy', targeting?: Targeting, nameOf: NameOf = byId,
): string {
  const lasting = side === 'player' ? lastingPower(effects) : null;
  return sentence(effects.flatMap((effect, i) => {
    // Power given and taken back later reads as power for a while.
    if (lasting && i === lasting.gain) return [`deal ${lasting.amount} more damage for ${lasting.rounds} rounds`];
    if (lasting && i === lasting.later) return [];
    if (side === 'enemy') return enemyPhrase(effect, range, nameOf);
    const earlier = effects.slice(0, i);
    const tamed = earlier.some((item) => item.kind === 'tame');
    // "It" only once the creature has been moved — or, for a move, once it
    // has been named at all.
    const moved = earlier.some((item) => item.kind === 'push' || item.kind === 'pull');
    const named = earlier.some((item) => NAMES_TARGET.has(item.kind));
    const mentioned = effect.kind === 'push' || effect.kind === 'pull' ? named : moved;
    return playerPhrase(effect, range, targeting, tamed, nameOf, mentioned);
  }));
}

/** A gem's effect happens on top of a card, so it reads as a rider. */
export function writeGemText(effects: EffectData[]): string {
  const text = sentence(effects.map((effect) => playerPhrase(effect, 1, 'enemy')));
  return text ? `${text.slice(0, -1)} when this card is played.` : '';
}

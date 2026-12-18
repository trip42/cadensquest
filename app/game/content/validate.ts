/* Is this content something the game can run?

   Two passes. The schema checks each file's shape. Then the cross-checks
   look at the content as a whole: every reference resolves, nothing
   enabled leans on something disabled, the zones still find the enemies
   they name. Problems come back as a list rather than a throw, because the
   editor wants to show all of them next to the fields they belong to.

   Errors stop the content being used — the game refuses to start on it
   and the editor refuses to save it. Warnings are things that will run
   but are almost certainly a mistake. */

import type { ZodError } from 'zod';
import { AMOUNT_SOURCES, type AmountSource, BOON_INFO, canGoInLater, EFFECT_INFO, type Effect, type EffectKind } from '../effects';
import { isAuraStat, STAT_NAMES, type StatKey } from '../stats';
import { tokenProblems } from '../text';
import { type AmountData, CONTENT_FILES, type Content, type ContentFile, type EffectData, FILE_SCHEMAS } from './schema';

export interface ContentIssue {
  level: 'error' | 'warning';
  file: ContentFile;
  /** The item it concerns, when there is one. */
  id?: string;
  /** Where inside the item, like `effects[0].amount`. */
  field?: string;
  message: string;
}

export interface Validation {
  /** The content, when it has no errors. */
  content: Content | null;
  issues: ContentIssue[];
}

function pathText(path: readonly PropertyKey[]): string {
  return path
    .map((part, i) => (typeof part === 'number' ? `[${part}]` : `${i ? '.' : ''}${String(part)}`))
    .join('');
}

function schemaIssues(file: ContentFile, data: unknown, error: ZodError): ContentIssue[] {
  return error.issues.map((issue) => {
    // Arrays of items: name the item by its id rather than its position.
    const [first, ...rest] = issue.path;
    if (typeof first === 'number' && Array.isArray(data)) {
      const item = data[first] as { id?: unknown } | undefined;
      const id = typeof item?.id === 'string' ? item.id : `#${first + 1}`;
      return { level: 'error', file, id, field: pathText(rest) || undefined, message: issue.message };
    }
    return { level: 'error', file, field: pathText(issue.path) || undefined, message: issue.message };
  });
}

/** Check raw content, file by file and then as a whole. */
export function validateContent(raw: Record<ContentFile, unknown>): Validation {
  const issues: ContentIssue[] = [];
  const parsed: Partial<Content> = {};

  for (const file of CONTENT_FILES) {
    const result = FILE_SCHEMAS[file].safeParse(raw[file]);
    if (result.success) (parsed as Record<string, unknown>)[file] = result.data;
    else issues.push(...schemaIssues(file, raw[file], result.error));
  }
  if (issues.length) return { content: null, issues };

  const content = parsed as Content;
  issues.push(...crossCheck(content));
  return { content: issues.some((issue) => issue.level === 'error') ? null : content, issues };
}

function crossCheck(content: Content): ContentIssue[] {
  const issues: ContentIssue[] = [];
  const error = (file: ContentFile, id: string | undefined, message: string, field?: string) =>
    issues.push({ level: 'error', file, id, field, message });
  const warn = (file: ContentFile, id: string | undefined, message: string, field?: string) =>
    issues.push({ level: 'warning', file, id, field, message });

  // Ids are unique within a file.
  for (const file of ['cards', 'enemy-cards', 'enemies', 'gems', 'talismans', 'props', 'auras'] as const) {
    const seen = new Set<string>();
    for (const item of content[file]) {
      if (seen.has(item.id)) error(file, item.id, `the id "${item.id}" is used twice`, 'id');
      seen.add(item.id);
    }
  }

  const cards = new Map(content.cards.map((card) => [card.id, card]));
  const enemyCards = new Map(content['enemy-cards'].map((card) => [card.id, card]));
  const enemies = new Map(content.enemies.map((enemy) => [enemy.id, enemy]));
  const gems = new Map(content.gems.map((gem) => [gem.id, gem]));
  const talismans = new Map(content.talismans.map((talisman) => [talisman.id, talisman]));
  const auraTypes = new Map(content.auras.map((type) => [type.id, type]));
  for (const type of content.auras) {
    const seen = new Set<string>();
    type.reactions?.forEach((reaction, i) => {
      const field = `reactions[${i}].with`;
      if (reaction.with === type.id) error('auras', type.id, 'a type cannot react with itself', field);
      else if (!auraTypes.has(reaction.with)) error('auras', type.id, `reacts with "${reaction.with}", which is not an aura type`, field);
      const key = `${reaction.does}:${reaction.with}`;
      if (seen.has(key)) warn('auras', type.id, 'the same reaction is listed twice', field);
      seen.add(key);
    });
  }

  // A boon raises the player's stats; an enemy has none.
  const offSide = (kind: string, side: 'player' | 'enemy') =>
    kind === 'boon'
      ? side === 'enemy'
      : !['aura', 'summon', 'area', 'later', 'trail'].includes(kind) && !EFFECT_INFO[kind as EffectKind][side];
  const labelOf = (kind: string) => (kind === 'boon' ? BOON_INFO.label : EFFECT_INFO[kind as EffectKind].label);

  /** A mark's own amounts: its rounds, and each on its tile. */
  const markAmounts = (effect: Extract<EffectData, { kind: 'aura' }>, at: string) => [
    { amount: effect.rounds, field: `${at}.rounds` },
    ...(['effects', 'enter', 'exit'] as const).flatMap((list) => (effect[list] ?? [])
      .map((tile, t) => ({ amount: tile.amount, field: `${at}.${list}[${t}].amount` }))),
  ];

  /** Every amount in a list of effects, with where it sits — an aura
   *  effect's rounds and the amounts on its tile count too. */
  const amountsIn = (effects: readonly EffectData[], at = 'effects'): Array<{ amount: AmountData; field: string }> =>
    effects.flatMap((effect, i): Array<{ amount: AmountData; field: string }> =>
      effect.kind === 'aura'
        ? markAmounts(effect, `${at}[${i}]`)
        : effect.kind === 'trail'
          ? [{ amount: effect.rounds, field: `${at}[${i}].rounds` }, ...markAmounts(effect.mark, `${at}[${i}].mark`)]
        : effect.kind === 'summon'
          ? [
            { amount: effect.amount, field: `${at}[${i}].amount` },
            ...(effect.rounds === undefined ? [] : [{ amount: effect.rounds, field: `${at}[${i}].rounds` }]),
          ]
          : effect.kind === 'area'
            ? effect.effects.flatMap((inner, t) => (inner.kind === 'later'
              ? [
                { amount: inner.rounds, field: `${at}[${i}].effects[${t}].rounds` },
                ...amountsIn(inner.effects, `${at}[${i}].effects[${t}].effects`),
              ]
              : [{ amount: inner.amount, field: `${at}[${i}].effects[${t}].amount` }]))
            : effect.kind === 'later'
              ? [
                { amount: effect.rounds, field: `${at}[${i}].rounds` },
                ...amountsIn(effect.effects, `${at}[${i}].effects`),
              ]
              : effect.kind === 'boon'
                ? [
                  { amount: effect.rounds, field: `${at}[${i}].rounds` },
                  ...(effect.add === undefined ? [] : [{ amount: effect.add, field: `${at}[${i}].add` }]),
                ]
                : [{ amount: effect.amount, field: `${at}[${i}].amount` }]);

  /** Every effect inside a Later — on its own, in a burst, or in another
   *  Later — with where it sits, so checks made on a card's own effects are
   *  made on these too. */
  const insideLaters = (effects: readonly EffectData[], at = 'effects'): Array<{ effect: EffectData; field: string }> =>
    effects.flatMap((effect, i) => {
      const laters = effect.kind === 'later' ? [{ later: effect, here: `${at}[${i}]` }]
        : effect.kind === 'area'
          ? effect.effects.flatMap((inner, t) => (inner.kind === 'later' ? [{ later: inner, here: `${at}[${i}].effects[${t}]` }] : []))
          : [];
      return laters.flatMap(({ later, here }) => [
        ...later.effects.map((inner, l) => ({ effect: inner, field: `${here}.effects[${l}]` })),
        ...insideLaters(later.effects, `${here}.effects`),
      ]);
    });

  const scaledOf = (amount: AmountData) => (typeof amount === 'object' ? amount.of : null);
  const usesX = (effects: readonly EffectData[]) => amountsIn(effects).some(({ amount }) => scaledOf(amount) === 'x');

  /** A marked tile can only carry verbs that mean something on a tile. */
  /** A burst, and a Later, land their effects the same way, so the same
   *  verbs. */
  /* A Later holds what can land with nothing aimed at (`canGoInLater`); a
     mark, burst or trail inside it is then checked like any other. */
  const checkLater = (file: ContentFile, id: string, later: Extract<EffectData, { kind: 'later' }>, here: string) => {
    later.effects.forEach((inner, l) => {
      if (!canGoInLater(inner.kind)) {
        error(file, id, `${labelOf(inner.kind)} cannot go in a Later — it lands with nothing aimed at`, `${here}.effects[${l}].kind`);
      }
    });
    checkTiles(file, id, later.effects, `${here}.effects`);
  };
  const checkTiles = (file: ContentFile, id: string, effects: readonly EffectData[], at = 'effects'): void => {
    effects.forEach((outer, i) => {
      if (outer.kind === 'later') {
        checkLater(file, id, outer, `${at}[${i}]`);
        return;
      }
      // A trail's mark is checked as any other mark.
      const effect = outer.kind === 'trail' ? outer.mark : outer;
      const here = outer.kind === 'trail' ? `${at}[${i}].mark` : `${at}[${i}]`;
      if (effect.kind !== 'aura' && effect.kind !== 'area') return;
      const type = effect.kind === 'aura' ? auraTypes.get(effect.type) : undefined;
      if (effect.kind === 'aura' && !type) {
        error(file, id, `marks the tile with "${effect.type}", which is not an aura type`, `${here}.type`);
      }
      const where = effect.kind === 'area' ? 'in a burst' : 'on a tile';
      const lists = effect.kind === 'aura' ? (['effects', 'enter', 'exit'] as const) : (['effects'] as const);
      for (const list of lists) {
        const items = (effect as { [key: string]: unknown })[list] as Array<{ kind: string; effects?: Array<{ kind: EffectKind }> }> | undefined;
        (items ?? []).forEach((tile, t) => {
          // A burst may carry a Later, which lands on each one caught.
          if (tile.kind === 'later') {
            checkLater(file, id, tile as Extract<EffectData, { kind: 'later' }>, `${here}.${list}[${t}]`);
            return;
          }
          if (!EFFECT_INFO[tile.kind as EffectKind].tile) {
            error(file, id, `${EFFECT_INFO[tile.kind as EffectKind].label} cannot go ${where}`, `${here}.${list}[${t}].kind`);
          }
        });
      }
      // A type that says what it is for (oil: fire spreads across it) may
      // be laid with nothing on it.
      if (effect.kind === 'aura' && !type?.text?.trim() && !effect.effects.length && !effect.enter?.length && !effect.exit?.length) {
        error(file, id, 'a marked tile needs at least one effect, unless its aura type has text saying what it is for', `${here}.effects`);
      }
    });
  };
  /** A summon names an enemy that exists, is not a guardian, and is not
   *  disabled while the thing summoning it is enabled. */
  const checkSummons = (file: ContentFile, id: string, enabled: boolean, effects: readonly EffectData[], at = 'effects') => {
    const all = [...effects.map((effect, i) => ({ effect, field: `${at}[${i}]` })), ...insideLaters(effects, at)];
    all.forEach(({ effect, field: where }) => {
      if (effect.kind !== 'summon') return;
      const field = `${where}.entity`;
      const creature = enemies.get(effect.entity);
      if (!creature) return error(file, id, `it summons "${effect.entity}", which is not an enemy`, field);
      if (creature.guardian) return error(file, id, `"${effect.entity}" is a guardian, which cannot be summoned`, field);
      if (enabled && !creature.enabled) error(file, id, `it summons "${effect.entity}", which is disabled`, field);
    });
  };
  for (const card of content.cards) checkSummons('cards', card.id, card.enabled, card.effects);
  for (const card of content['enemy-cards']) checkSummons('enemy-cards', card.id, card.enabled, card.effects);
  for (const gem of content.gems) checkSummons('gems', gem.id, gem.enabled, gem.effects);
  for (const talisman of content.talismans) {
    talisman.triggers?.forEach((trigger, t) => checkSummons('talismans', talisman.id, talisman.enabled, trigger.effects, `triggers[${t}].effects`));
  }

  /** A boon has to raise its stat somehow. */
  const checkBoons = (file: ContentFile, id: string, effects: readonly EffectData[], at = 'effects') => {
    const all = [...effects.map((effect, i) => ({ effect, field: `${at}[${i}]` })), ...insideLaters(effects, at)];
    all.forEach(({ effect, field }) => {
      if (effect.kind === 'boon' && effect.add === undefined && effect.mul === undefined) {
        error(file, id, 'a boon needs an amount to add or a number to multiply by', field);
      }
    });
  };
  for (const card of content.cards) checkBoons('cards', card.id, card.effects);
  for (const card of content['enemy-cards']) checkBoons('enemy-cards', card.id, card.effects);
  for (const gem of content.gems) checkBoons('gems', gem.id, gem.effects);
  for (const talisman of content.talismans) {
    talisman.triggers?.forEach((trigger, t) => checkBoons('talismans', talisman.id, trigger.effects, `triggers[${t}].effects`));
  }

  /* What names an aura type names one that exists — and only what is about
     one: Prolong and Pulse, an `auras` amount, a boon or talisman modifier
     of an aura stat. Walks everything, however deep: a Later, a burst, a
     trail's mark, a mark's enter and exit. On the way, `random` goes on
     Discard and nothing else. */
  const checkAuraNames = (file: ContentFile, id: string, value: unknown, field: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => checkAuraNames(file, id, item, `${field}[${i}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    const item = value as { kind?: string; stat?: string; of?: string; aura?: string };
    const wants = item.of !== undefined ? item.of === 'auras'
      : item.stat !== undefined ? isAuraStat(item.stat as StatKey)
      : item.kind !== undefined && item.kind in EFFECT_INFO ? !!EFFECT_INFO[item.kind as EffectKind].aura
      : undefined;
    if (wants === true && !item.aura) {
      const what = item.of !== undefined ? 'counting aura tiles' : item.stat !== undefined ? `${STAT_NAMES[item.stat as StatKey]}` : labelOf(item.kind!);
      error(file, id, `${what} needs an aura type: which aura it is about`, `${field}.aura`);
    } else if (wants === false && item.aura) {
      error(file, id, 'only Prolong, Pulse, counting aura tiles and the aura stats name an aura', `${field}.aura`);
    }
    if ((item as { random?: boolean }).random !== undefined && item.kind !== 'discard') {
      error(file, id, 'only Discard can be at random', `${field}.random`);
    }
    if (item.aura && !auraTypes.has(item.aura)) error(file, id, `"${item.aura}" is not an aura type`, `${field}.aura`);
    for (const [key, inner] of Object.entries(value)) {
      if (inner && typeof inner === 'object') checkAuraNames(file, id, inner, `${field}.${key}`);
    }
  };
  for (const card of content.cards) checkAuraNames('cards', card.id, card.effects, 'effects');
  for (const card of content['enemy-cards']) checkAuraNames('enemy-cards', card.id, card.effects, 'effects');
  for (const gem of content.gems) checkAuraNames('gems', gem.id, gem.effects, 'effects');
  for (const enemy of content.enemies) if (enemy.onDeath) checkAuraNames('enemies', enemy.id, enemy.onDeath, 'onDeath');
  for (const talisman of content.talismans) {
    if (talisman.modifiers) checkAuraNames('talismans', talisman.id, talisman.modifiers, 'modifiers');
    if (talisman.triggers) checkAuraNames('talismans', talisman.id, talisman.triggers, 'triggers');
  }

  for (const card of content.cards) checkTiles('cards', card.id, card.effects);
  for (const card of content['enemy-cards']) checkTiles('enemy-cards', card.id, card.effects);
  for (const gem of content.gems) checkTiles('gems', gem.id, gem.effects);
  for (const talisman of content.talismans) {
    talisman.triggers?.forEach((trigger, t) => checkTiles('talismans', talisman.id, trigger.effects, `triggers[${t}].effects`));
  }

  // Player cards.
  for (const card of content.cards) {
    // X is what an X card spent, so it only means something on one.
    if (card.cost === 'X' && !usesX(card.effects)) {
      warn('cards', card.id, 'it costs X but nothing on it uses X — it just spends all your energy', 'cost');
    }
    for (const { amount, field } of amountsIn(card.effects)) {
      if (card.cost !== 'X' && scaledOf(amount) === 'x') {
        warn('cards', card.id, 'X is the energy an X card spends — on this card it is always 0', field);
      }
    }
    for (const { effect, field } of insideLaters(card.effects)) {
      if (offSide(effect.kind, 'player')) warn('cards', card.id, `${labelOf(effect.kind)} does nothing on a player card`, `${field}.kind`);
    }
    card.effects.forEach((effect, i) => {
      if (offSide(effect.kind, 'player')) {
        warn('cards', card.id, `${labelOf(effect.kind)} does nothing on a player card`, `effects[${i}].kind`);
      }
      if (effect.kind === 'damage' && card.targeting !== 'enemy') {
        warn('cards', card.id, 'Damage needs the card to target an enemy', `effects[${i}].kind`);
      }
      if (effect.kind === 'step' && card.targeting !== 'cell') {
        warn('cards', card.id, 'Leap needs the card to target a square', `effects[${i}].kind`);
      }
      if ((effect.kind === 'push' || effect.kind === 'pull') && card.targeting !== 'enemy' && card.targeting !== 'ally') {
        warn('cards', card.id, `${EFFECT_INFO[effect.kind].label} needs the card to target a creature`, `effects[${i}].kind`);
      }
      if (effect.kind === 'command' && card.targeting !== 'ally') {
        warn('cards', card.id, 'Command needs the card to target an ally', `effects[${i}].kind`);
      }
      if (effect.kind === 'tame' && card.targeting !== 'enemy') {
        warn('cards', card.id, 'Tame needs the card to target an enemy', `effects[${i}].kind`);
      }
      if (effect.kind === 'tame' && i > 0) {
        warn('cards', card.id, 'put Tame first — only then does the card light up just the enemies it can turn', `effects[${i}].kind`);
      }
      // Mend heals the creature targeted: an ally, or an enemy tamed earlier
      // on the same card.
      const tamesFirst = card.effects.slice(0, i).some((earlier) => earlier.kind === 'tame');
      if (effect.kind === 'mend' && card.targeting !== 'ally' && !(card.targeting === 'enemy' && tamesFirst)) {
        warn('cards', card.id, 'Mend needs the card to target an ally, or to Tame the enemy first', `effects[${i}].kind`);
      }
    });
    if ((card.targeting === 'enemy' || card.targeting === 'cell') && card.range < 1) {
      warn('cards', card.id, 'a targeted card needs a range of at least 1', 'range');
    }
    if (!card.text.trim()) warn('cards', card.id, 'has no rules text', 'text');
    for (const problem of tokenProblems(card.text, card.effects as Effect[])) error('cards', card.id, problem, 'text');
  }

  // Enemy cards.
  for (const card of content['enemy-cards']) {
    for (const { effect, field } of insideLaters(card.effects)) {
      if (offSide(effect.kind, 'enemy')) warn('enemy-cards', card.id, `${labelOf(effect.kind)} does nothing for an enemy`, `${field}.kind`);
    }
    card.effects.forEach((effect, i) => {
      if (offSide(effect.kind, 'enemy')) {
        warn('enemy-cards', card.id, `${labelOf(effect.kind)} does nothing for an enemy`, `effects[${i}].kind`);
      }
      // An enemy's block falls as it starts to act, so "its block" is only
      // what this card has given it so far.
      const gainedBlock = card.effects.slice(0, i).some((earlier) => earlier.kind === 'block');
      if ('amount' in effect && effect.kind !== 'summon' && scaledOf(effect.amount) === 'block' && !gainedBlock) {
        warn('enemy-cards', card.id, "an enemy's block falls when it starts to act, so this is 0 unless an earlier effect gains block", `effects[${i}].amount`);
      }
    });
    // An enemy has no energy and no hand: those read as zero for it.
    for (const { amount, field } of amountsIn(card.effects)) {
      const of = scaledOf(amount) as AmountSource | null;
      if (of && !AMOUNT_SOURCES[of].enemy) {
        warn('enemy-cards', card.id, `an enemy has no ${AMOUNT_SOURCES[of].phrase} — this is always 0`, field);
      }
    }
    if (!card.text.trim()) warn('enemy-cards', card.id, 'has no text for the enemy tooltip', 'text');
    for (const problem of tokenProblems(card.text, card.effects as Effect[])) error('enemy-cards', card.id, problem, 'text');
    // A tamed creature shows the same text, so "toward you" would be wrong
    // half the time. Say "closer", "its target".
    if (/\byour?\b/i.test(card.text)) {
      warn('enemy-cards', card.id, 'says "you", but allies play enemy cards too — word it without "you" ("closer", "its target")', 'text');
    }
  }

  // Numbers in text follow the effects on cards only. A gem's or a
  // talisman's text is shown as written, so a token there would show as
  // braces.
  for (const file of ['gems', 'talismans'] as const) {
    for (const item of content[file]) {
      if (/[{}]/.test(item.text)) error(file, item.id, 'number tokens like {1} work in card and enemy card text only — write the number', 'text');
    }
  }

  // Enemies: their decks, their rewards.
  /** Everyone a creature's fall summons, and theirs in turn. */
  const fallsInto = (id: string): Set<string> => {
    const seen = new Set<string>();
    const visit = (from: string) => {
      const effects = enemies.get(from)?.onDeath ?? [];
      const all = [...effects, ...insideLaters(effects).map(({ effect }) => effect)];
      for (const effect of all) {
        if (effect.kind !== 'summon' || seen.has(effect.entity)) continue;
        seen.add(effect.entity);
        visit(effect.entity);
      }
    };
    visit(id);
    return seen;
  };

  for (const enemy of content.enemies) {
    enemy.deck.forEach((cardId, i) => {
      const card = enemyCards.get(cardId);
      if (!card) return error('enemies', enemy.id, `its deck names "${cardId}", which is not an enemy card`, `deck[${i}]`);
      if (enemy.enabled && !card.enabled) {
        error('enemies', enemy.id, `its deck uses "${cardId}", which is disabled`, `deck[${i}]`);
      }
    });
    // A deck plays in order and loops; lost cards drop out as they are
    // played. All lost, it runs out — then the creature stands idle.
    if (enemy.deck.length && enemy.deck.every((cardId) => enemyCards.get(cardId)?.lost)) {
      warn('enemies', enemy.id, `every card in its deck is lost, so after ${enemy.deck.length} turn${enemy.deck.length === 1 ? '' : 's'} it does nothing`, 'deck');
    }
    // Setting fire under the player counts as an attack too.
    const attacks = enemy.deck.some((cardId) => enemyCards.get(cardId)?.effects.some((effect) =>
      effect.kind === 'damage'
      || (effect.kind === 'area' && effect.effects.some((tile) => tile.kind === 'damage'))
      || (effect.kind === 'aura' && [...effect.effects, ...(effect.enter ?? []), ...(effect.exit ?? [])].some((tile) => tile.kind === 'damage'))));
    if (!attacks) warn('enemies', enemy.id, 'nothing in its deck deals damage', 'deck');

    // What it does as it falls: what a Later may hold, played from where it
    // fell — and nothing that would land on itself, for it is gone.
    if (enemy.onDeath) {
      enemy.onDeath.forEach((effect, i) => {
        const field = `onDeath[${i}].kind`;
        if (!canGoInLater(effect.kind)) {
          error('enemies', enemy.id, `${labelOf(effect.kind)} cannot happen as it falls — it lands with nothing aimed at`, field);
        } else if (effect.kind === 'boon' || effect.kind === 'trail'
          || ('amount' in effect && effect.kind !== 'summon' && EFFECT_INFO[effect.kind as EffectKind].tile)) {
          warn('enemies', enemy.id, `${labelOf(effect.kind)} would land on the fallen creature itself, so it does nothing`, field);
        }
      });
      checkTiles('enemies', enemy.id, enemy.onDeath, 'onDeath');
      checkSummons('enemies', enemy.id, enemy.enabled, enemy.onDeath, 'onDeath');
      // A split that splits into itself would never stop.
      if (fallsInto(enemy.id).has(enemy.id)) {
        error('enemies', enemy.id, 'as it falls it summons something that, sooner or later, summons it again — it would never stop', 'onDeath');
      }
    }

    for (const gemId of Object.keys(enemy.reward?.gemWeights ?? {})) {
      if (!gems.has(gemId)) error('enemies', enemy.id, `its rewards name the gem "${gemId}", which does not exist`, 'reward.gemWeights');
    }
    for (const talismanId of enemy.reward?.talismanPool ?? []) {
      if (!talismans.has(talismanId)) {
        error('enemies', enemy.id, `its rewards name the talisman "${talismanId}", which does not exist`, 'reward.talismanPool');
      }
    }
  }

  // Talisman triggers are not cards, so X is always 0 for them.
  for (const talisman of content.talismans) {
    talisman.triggers?.forEach((trigger, t) => {
      if (usesX(trigger.effects)) warn('talismans', talisman.id, 'X is always 0 here — nothing was spent', `triggers[${t}].effects`);
    });
  }

  // The starting deck.
  content.run.startingDeck.forEach((cardId, i) => {
    const card = cards.get(cardId);
    if (!card) error('run', undefined, `the starting deck names "${cardId}", which is not a card`, `startingDeck[${i}]`);
    else if (!card.enabled) error('run', undefined, `the starting deck uses "${cardId}", which is disabled`, `startingDeck[${i}]`);
  });

  // Zones: at least one floor; each chunk names enemies that exist and are
  // not guardians, and guardians that are.
  if (!content.zones.length) error('zones', undefined, 'there must be at least one zone — a run needs a floor');
  const names = new Set<string>();
  for (const zone of content.zones) {
    // Backdrops are found by a floor's name, so two alike would share one.
    const name = zone.name.trim().toLowerCase();
    if (names.has(name)) error('zones', zone.id, `another zone is also called "${zone.name}"`, 'name');
    names.add(name);
    if (zone.terrain.minHeight > zone.terrain.maxHeight) {
      error('zones', zone.id, 'its lowest ground is higher than its highest', 'terrain.minHeight');
    }
    zone.chunks.forEach((chunk, c) => {
      const which = `chunk ${c + 1}`;
      chunk.enemies.forEach((enemyId, i) => {
        const enemy = enemies.get(enemyId);
        const field = `chunks[${c}].enemies[${i}]`;
        if (!enemy) error('zones', zone.id, `${which} spawns "${enemyId}", which does not exist`, field);
        else if (enemy.guardian) error('zones', zone.id, `"${enemyId}" is a guardian, so it cannot spawn at random — list it under the chunk's guardians`, field);
      });
      if (chunk.density > 0 && !chunk.enemies.some((enemyId) => enemies.get(enemyId)?.enabled)) {
        warn('zones', zone.id, `${which} has nobody enabled to spawn — it will be empty`, `chunks[${c}].enemies`);
      }
      chunk.guardians?.forEach((enemyId, i) => {
        const enemy = enemies.get(enemyId);
        const field = `chunks[${c}].guardians[${i}]`;
        if (!enemy) error('zones', zone.id, `${which} is guarded by "${enemyId}", which does not exist`, field);
        else if (!enemy.guardian) error('zones', zone.id, `"${enemyId}" guards ${which}, so it must be marked as a guardian`, field);
      });
      chunk.props?.forEach((entry, i) => {
        if (!content.props.some((prop) => prop.id === entry.prop)) {
          error('zones', zone.id, `${which} has the prop "${entry.prop}", which does not exist`, `chunks[${c}].props[${i}].prop`);
        }
      });
      if (chunk.guardians?.length && !chunk.guardians.some((enemyId) => enemies.get(enemyId)?.enabled)) {
        warn('zones', zone.id, `every guardian of ${which} is disabled — nobody will stand there`, `chunks[${c}].guardians`);
      }
    });
  }
  for (const file of ['zones'] as const) {
    const seen = new Set<string>();
    for (const item of content[file]) {
      if (seen.has(item.id)) error(file, item.id, `"${item.id}" is listed twice`, 'id');
      seen.add(item.id);
    }
  }

  // Rewards need something to offer.
  for (const rarity of ['normal', 'rare', 'mythic'] as const) {
    if (!content.cards.some((card) => card.enabled && card.rarity === rarity)) {
      warn('cards', undefined, `no enabled ${rarity} cards — rewards cannot offer that rarity`);
    }
  }
  if (!content.gems.some((gem) => gem.enabled)) warn('gems', undefined, 'no enabled gems — gem rewards turn into cards');
  for (const gem of content.gems) {
    if (!gem.effects.length && !gem.cost && (gem.damage ?? 1) === 1 && (gem.block ?? 1) === 1) {
      error('gems', gem.id, 'a gem needs an effect, or to change the card\'s cost, damage or block', 'effects');
    }
  }

  return issues;
}

/** One line per issue, for a console or a thrown error. */
export function formatIssue(issue: ContentIssue): string {
  const where = [issue.file, issue.id, issue.field].filter(Boolean).join(' › ');
  return `${issue.level === 'error' ? 'ERROR' : 'warn '} ${where}: ${issue.message}`;
}

<script setup lang="ts">
/* The effects on a card, gem or talisman trigger: what happens, in order.
   Each row is a verb and an amount — or an Aura, which marks a tile with a
   list of its own: what happens to whoever stands there, for how many
   rounds, and the tile's colour while it lasts.

   Verbs that do nothing for this side are still offered — the validator
   warns — but marked, so the choice is an informed one. Inside an aura
   mark only verbs that mean something on a tile are offered, and no
   an aura within an aura. */
import { computed } from 'vue';
import type { ContentIssue, EffectData } from '~/game/content';
import {
  AREA_INFO, BOON_INFO, EFFECT_INFO, EFFECT_KINDS, type EffectKind, LATER_INFO, laterVerb, SUMMON_INFO, AURA_INFO,
  TRAIL_INFO,
} from '~/game/effects';
import { isAuraStat, STAT_KEYS, STAT_NAMES, type StatKey } from '~/game/stats';
import EditorAuraPicker from './AuraPicker.vue';
import { useEditorStore } from '~/stores/editor';

const props = defineProps<{
  effects: EffectData[];
  side: 'player' | 'enemy';
  /** These are a marked tile's effects. */
  onTile?: boolean;
  /** A burst's effects: tile verbs, and a Later each one caught takes. */
  inBurst?: boolean;
  /** A Later's effects: what can land with nothing aimed at — verbs on
   *  oneself, and a summon, mark, burst, boon, trail or Later. */
  inLater?: boolean;
  /** Issues for the item, to flag the rows they point at. */
  issues?: ContentIssue[];
  /** Where these effects sit inside the item, for matching issues. */
  path?: string;
}>();

const at = (index: number) => `${props.path ?? 'effects'}[${index}]`;
const kinds = props.inLater ? EFFECT_KINDS.filter(laterVerb)
  : props.onTile ? EFFECT_KINDS.filter((kind) => EFFECT_INFO[kind].tile) : EFFECT_KINDS;
const info = (kind: string) =>
  kind === 'aura' ? { ...AURA_INFO, player: true, enemy: true, tile: false }
    : kind === 'summon' ? { ...SUMMON_INFO, player: true, enemy: true, tile: false }
    : kind === 'area' ? { ...AREA_INFO, player: true, enemy: true, tile: false }
      : kind === 'later' ? { ...LATER_INFO, player: true, enemy: true, tile: false }
        : kind === 'boon' ? { ...BOON_INFO, player: true, enemy: false, tile: false }
        : kind === 'trail' ? { ...TRAIL_INFO, player: true, enemy: true, tile: false }
          : EFFECT_INFO[kind as EffectKind];

/** A boon either adds to its stat or multiplies it. */
function setBoonMode(effect: { add?: unknown; mul?: number }, mode: string): void {
  if (mode === 'mul') {
    delete effect.add;
    effect.mul = 2;
  } else {
    delete effect.mul;
    effect.add = 2;
  }
}

/** What can be summoned: every enemy in the draft but the guardians. */
const editor = useEditorStore();
const summonable = computed(() => (editor.draft?.enemies ?? []).filter((enemy) => !enemy.guardian));
/** The aura types a mark can be, from the Auras tab. */
const auraTypes = computed(() => editor.draft?.auras ?? []);
const firstAura = () => auraTypes.value[0]?.id ?? 'fire';
/** A verb about one aura type (Prolong, Pulse) names it; no other verb does. */
const auraVerb = (effect: { kind: string }) => effect.kind in EFFECT_INFO && !!EFFECT_INFO[effect.kind as EffectKind].aura;
function syncAura(effect: { kind: string; aura?: string }): void {
  if (auraVerb(effect)) effect.aura ??= firstAura();
  else delete effect.aura;
}
/** Only a Discard says how its cards are picked: chosen, unless at random. */
function setRandom(effect: { random?: boolean }, random: boolean): void {
  if (random) effect.random = true;
  else delete effect.random;
}
/** A boon of an aura stat names its aura; one of any other stat does not. */
function setBoonStat(effect: { stat: string; aura?: string }, stat: string): void {
  effect.stat = stat;
  if (isAuraStat(stat as StatKey)) effect.aura ??= firstAura();
  else delete effect.aura;
}
const colourOf = (type: string) => auraTypes.value.find((item) => item.id === type)?.look.colour ?? '#ffffff';

/** An aura's radius is optional: 0 or left out is the one tile. */
function setRadius(effect: { radius?: number }, raw: string): void {
  const value = Math.max(0, Math.min(3, Math.round(Number(raw) || 0)));
  if (value) effect.radius = value;
  else delete effect.radius;
}

/** A burst's `affects` is optional: left out, it hits everyone. */
function setAffects(effect: { affects?: string }, value: string): void {
  if (value === 'all') delete effect.affects;
  else effect.affects = value;
}

/** A summon's lifetime is optional: off, it stays until it falls. */
function setLasting(effect: { rounds?: unknown }, on: boolean): void {
  if (on) effect.rounds = 3;
  else delete effect.rounds;
}
const usable = (kind: string) => (props.onTile ? info(kind).tile : info(kind)[props.side]);

function rowProblems(index: number): string[] {
  const prefix = at(index);
  // An aura row's own effects show their problems on their own rows.
  return (props.issues ?? [])
    .filter((issue) => issue.field?.startsWith(prefix)
      && !['effects', 'enter', 'exit'].some((list) => issue.field!.startsWith(`${prefix}.${list}[`)))
    .map((issue) => issue.message);
}

/** Changing to or from Aura changes the effect's shape. */
function setKind(index: number, kind: string): void {
  const current = props.effects[index]!;
  if (kind === 'aura') {
    props.effects[index] = { kind: 'aura', rounds: 3, type: auraTypes.value[0]?.id ?? 'fire', effects: [{ kind: 'damage', amount: 3 }] };
  } else if (kind === 'area') {
    props.effects[index] = { kind: 'area', radius: 1, colour: '#feae34', effects: [{ kind: 'damage', amount: 4 }] };
  } else if (kind === 'later') {
    props.effects[index] = { kind: 'later', rounds: 2, effects: [{ kind: 'losePower', amount: 1 }] };
  } else if (kind === 'summon') {
    const first = summonable.value[0];
    props.effects[index] = { kind: 'summon', entity: first?.id ?? 'bug', amount: first?.maxHp ?? 6 };
  } else if (kind === 'trail') {
    props.effects[index] = {
      kind: 'trail', rounds: 3, mark: { kind: 'aura', rounds: 2, type: 'fire', effects: [{ kind: 'damage', amount: 1 }] },
    };
  } else if (kind === 'boon') {
    props.effects[index] = { kind: 'boon', stat: 'auraDamage', aura: firstAura(), add: 2, rounds: 2 };
  } else if (
    ['aura', 'summon', 'area', 'later', 'boon', 'trail'].includes(current.kind)
  ) {
    props.effects[index] = { kind: kind as EffectKind, amount: 3 };
    syncAura(props.effects[index] as { kind: string; aura?: string });
  } else {
    current.kind = kind as EffectKind;
    syncAura(current as { kind: string; aura?: string });
    if (kind !== 'discard') setRandom(current as { random?: boolean }, false);
  }
}

/** A mark's enter and exit lists are optional; left out, it has neither. */
function setCrossing(effect: { enter?: unknown[]; exit?: unknown[] }, on: boolean): void {
  if (on) {
    effect.enter = [{ kind: 'power', amount: 1 }];
    effect.exit = [{ kind: 'losePower', amount: 1 }];
  } else {
    delete effect.enter;
    delete effect.exit;
  }
}

function add(): void {
  props.effects.push({ kind: 'damage', amount: 3 });
}

function move(index: number, by: number): void {
  const [item] = props.effects.splice(index, 1);
  props.effects.splice(index + by, 0, item!);
}
</script>

<template>
  <div class="effects">
    <div v-for="(effect, index) in effects" :key="index" class="effect" :class="{ 'is-aura': ['aura', 'area', 'later', 'trail'].includes(effect.kind) }">
      <span class="effect-step">{{ index + 1 }}</span>
      <select :value="effect.kind" :title="info(effect.kind).help" aria-label="Effect" @change="setKind(index, ($event.target as HTMLSelectElement).value)">
        <option v-for="kind in kinds" :key="kind" :value="kind">
          {{ EFFECT_INFO[kind].label }}{{ usable(kind) ? '' : ' (no effect here)' }}
        </option>
        <option v-if="!onTile" value="aura">{{ AURA_INFO.label }}</option>
        <option v-if="!onTile" value="summon">{{ SUMMON_INFO.label }}</option>
        <option v-if="!onTile" value="area">{{ AREA_INFO.label }}</option>
        <option v-if="!onTile || inBurst" value="later">{{ LATER_INFO.label }}</option>
        <option v-if="!onTile" value="trail">{{ TRAIL_INFO.label }}</option>
        <option v-if="!onTile" value="boon">{{ BOON_INFO.label }}{{ usable('boon') ? '' : ' (no effect here)' }}</option>
      </select>

      <template v-if="effect.kind === 'trail'">
        <span class="aura-head">
          <span class="op">for</span>
          <EditorAmountInput :effect="effect" field="rounds" :side="side" />
          <span class="op">rounds, each tile left is marked for</span>
          <EditorAmountInput :effect="effect.mark" field="rounds" :side="side" />
          <span class="op">rounds, as</span>
          <i class="swatch" :style="{ background: colourOf(effect.mark.type) }" />
          <select v-model="effect.mark.type" aria-label="Aura type" title="Defined on the Auras tab: how it looks, and whether it counts as fire.">
            <option v-for="type in auraTypes" :key="type.id" :value="type.id">{{ type.name }}</option>
          </select>
        </span>
      </template>
      <template v-else-if="effect.kind === 'boon'">
        <span class="aura-head">
          <select :value="effect.stat" aria-label="Stat" @change="setBoonStat(effect, ($event.target as HTMLSelectElement).value)">
            <option v-for="key in STAT_KEYS" :key="key" :value="key">{{ STAT_NAMES[key] }}</option>
          </select>
          <template v-if="isAuraStat(effect.stat)">
            <span class="op">of</span>
            <EditorAuraPicker :target="effect" />
          </template>
          <select :value="effect.mul === undefined ? 'add' : 'mul'" aria-label="How" @change="setBoonMode(effect, ($event.target as HTMLSelectElement).value)">
            <option value="add">raised by</option>
            <option value="mul">multiplied by</option>
          </select>
          <EditorAmountInput v-if="effect.mul === undefined" :effect="effect" field="add" :side="side" />
          <input v-else v-model.number="effect.mul" type="number" min="0.5" max="10" step="0.5" class="num small" aria-label="Multiplier">
          <span class="op">for</span>
          <EditorAmountInput :effect="effect" field="rounds" :side="side" />
          <span class="op">rounds</span>
        </span>
      </template>

      <template v-else-if="effect.kind === 'aura'">
        <span class="aura-head">
          <span class="op">for</span>
          <EditorAmountInput :effect="effect" field="rounds" :side="side" />
          <span class="op">rounds, as</span>
          <i class="swatch" :style="{ background: colourOf(effect.type) }" />
          <select v-model="effect.type" aria-label="Aura type" title="Defined on the Auras tab: how it looks, and whether it counts as fire.">
            <option v-for="type in auraTypes" :key="type.id" :value="type.id">{{ type.name }}</option>
          </select>
          <span class="op">over radius</span>
          <input :value="effect.radius ?? 0" type="number" min="0" max="3" class="num small" aria-label="Radius" @input="setRadius(effect, ($event.target as HTMLInputElement).value)">
        </span>
      </template>
      <template v-else-if="effect.kind === 'area'">
        <span class="aura-head">
          <span class="op">radius</span>
          <input v-model.number="effect.radius" type="number" min="0" max="3" class="num small" aria-label="Radius">
          <span class="op">hits</span>
          <select :value="effect.affects ?? 'all'" aria-label="Who it hits" @change="setAffects(effect, ($event.target as HTMLSelectElement).value)">
            <option value="all">everyone — friends too</option>
            <option value="foes">only foes</option>
            <option value="friends">only your side</option>
          </select>
          <input v-model="effect.colour" type="color" aria-label="Burst colour">
        </span>
      </template>
      <template v-else-if="effect.kind === 'later'">
        <span class="aura-head">
          <span class="op">in</span>
          <EditorAmountInput :effect="effect" field="rounds" :side="side" />
          <span class="op">rounds</span>
        </span>
      </template>
      <template v-else-if="effect.kind === 'summon'">
        <span class="aura-head">
          <select v-model="effect.entity" aria-label="Creature">
            <option v-for="enemy in summonable" :key="enemy.id" :value="enemy.id">
              {{ enemy.name }}{{ enemy.enabled ? '' : ' (disabled)' }}
            </option>
          </select>
          <span class="op">with</span>
          <EditorAmountInput :effect="effect" :side="side" />
          <span class="op">health</span>
          <label class="inline">
            <input type="checkbox" :checked="effect.rounds !== undefined" @change="setLasting(effect, ($event.target as HTMLInputElement).checked)">
            <span class="op">lasts</span>
          </label>
          <template v-if="effect.rounds !== undefined">
            <EditorAmountInput :effect="effect" field="rounds" :side="side" />
            <span class="op">rounds</span>
          </template>
        </span>
      </template>
      <span v-else-if="effect.kind === 'discard'" class="aura-head">
        <EditorAmountInput :effect="effect" :side="side" />
        <select :value="effect.random ? 'random' : 'chosen'" aria-label="Which cards" @change="setRandom(effect, ($event.target as HTMLSelectElement).value === 'random')">
          <option value="chosen">cards the player chooses</option>
          <option value="random">cards at random</option>
        </select>
      </span>
      <EditorAmountInput v-else-if="effect.kind !== 'step'" :effect="effect" :side="side" />
      <span v-else class="effect-note">uses the card's range</span>
      <template v-if="auraVerb(effect)">
        <span class="op">every</span>
        <EditorAuraPicker :target="effect as { aura?: string }" />
      </template>

      <span class="effect-help">{{ info(effect.kind).help }}</span>
      <span class="effect-tools">
        <button type="button" class="icon-btn" :disabled="index === 0" aria-label="Move up" @click="move(index, -1)">↑</button>
        <button type="button" class="icon-btn" :disabled="index === effects.length - 1" aria-label="Move down" @click="move(index, 1)">↓</button>
        <button type="button" class="icon-btn" aria-label="Remove" @click="effects.splice(index, 1)">✕</button>
      </span>

      <div v-if="effect.kind === 'aura'" class="tile-effects">
        <span class="tile-label">Whoever is on the tile, each round:</span>
        <EditorEffectList :effects="effect.effects" :side="side" on-tile :issues="issues" :path="`${at(index)}.effects`" />
        <label class="tile-label">
          <input type="checkbox" :checked="!!(effect.enter || effect.exit)" @change="setCrossing(effect, ($event.target as HTMLInputElement).checked)">
          On entering and leaving
        </label>
        <template v-if="effect.enter || effect.exit">
          <span class="tile-label">Once, as a creature arrives:</span>
          <EditorEffectList :effects="(effect.enter ??= [])" :side="side" on-tile :issues="issues" :path="`${at(index)}.enter`" />
          <span class="tile-label">Once, as it leaves or the mark runs out:</span>
          <EditorEffectList :effects="(effect.exit ??= [])" :side="side" on-tile :issues="issues" :path="`${at(index)}.exit`" />
        </template>
      </div>
      <div v-if="effect.kind === 'trail'" class="tile-effects">
        <span class="tile-label">Whoever is on a tile left behind, each round:</span>
        <EditorEffectList :effects="effect.mark.effects" :side="side" on-tile :issues="issues" :path="`${at(index)}.mark.effects`" />
      </div>
      <div v-if="effect.kind === 'later'" class="tile-effects">
        <span class="tile-label">Then, on {{ side === 'player' ? 'you' : 'it' }} — or beside, under or around {{ side === 'player' ? 'you' : 'it' }}, aimed at nothing:</span>
        <EditorEffectList :effects="effect.effects" :side="side" in-later :issues="issues" :path="`${at(index)}.effects`" />
      </div>
      <div v-if="effect.kind === 'area'" class="tile-effects">
        <span class="tile-label">Each creature caught:</span>
        <EditorEffectList :effects="effect.effects" :side="side" on-tile in-burst :issues="issues" :path="`${at(index)}.effects`" />
      </div>

      <span v-for="problem in rowProblems(index)" :key="problem" class="field-problem effect-problem">{{ problem }}</span>
    </div>
    <button type="button" class="btn small" @click="add">+ Add effect</button>
  </div>
</template>

<style scoped>
.swatch { display: inline-block; width: 12px; height: 12px; border-radius: 3px; border: 1px solid rgba(255, 255, 255, 0.3); }
.effects { display: flex; flex-direction: column; gap: 6px; }
.effect {
  display: grid;
  /* The amount takes the free width — "Based on" needs four controls —
     and the help runs underneath rather than being squeezed beside it. */
  grid-template-columns: 22px 150px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  padding: 6px 8px;
  background: var(--ed-well);
  border-radius: 6px;
}
.effect.is-aura { border: 1px solid var(--ed-line); }
.effect-step { color: var(--ed-muted); font-size: 12px; text-align: center; }
.effect-note { color: var(--ed-muted); font-size: 12px; }
.effect-help { grid-column: 2 / -1; grid-row: 2; color: var(--ed-muted); font-size: 12px; }
.effect-tools { grid-column: 4; grid-row: 1; display: flex; gap: 2px; justify-self: end; }
.effect-problem { grid-column: 2 / -1; }
.aura-head { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.op { color: var(--ed-muted); font-size: 13px; }
.tile-effects { grid-column: 2 / -1; display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 6px; background: var(--ed-bg); }
.tile-label { color: var(--ed-muted); font-size: 12px; }
</style>

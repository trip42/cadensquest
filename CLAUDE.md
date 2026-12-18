# CLAUDE.md

Notes for future Claude sessions working in this repo. Read this before
changing anything; it records decisions that are not obvious from the code
and mistakes that have already been made once.

## What this is

Caden's Quest: an isometric, card-driven roguelike. The player walks a
procedurally generated ribbon of terrain, spending cards to fight and
discarding cards to move, going down through one floor per zone to find the
way out of the last.

Nuxt 4 + Vue 3 + Pinia + TypeScript. Client-only (`ssr: false`). Vitest for
tests, which run headless with no browser.

```bash
npm run dev          # http://localhost:3000, and the content editor at /editor
npm test             # vitest: map invariants, rules, content, every effect
npm run typecheck    # vue-tsc --build across app, server, tests and sim
npm run build
npm run sim          # the fun simulator: a bot plays thousands of runs
```

`?seed=90210` on the URL replays a run exactly. Use it when reproducing
anything — the whole world comes from that number (and from the content
files, which are the other half of a run). `?try=card:fire` (or `enemy:`,
`enemy-card:`, `gem:`, `talisman:`, `zone:`) starts a run with one thing
arranged up front — the editor's "Try it", and the quickest way to test
anything. `zone:bog` starts on that floor, `zone:bog@3` at the start of
its third chunk (`startOnFloor`); a zone is arranged first, so
`?try=zone:bog@2,card:fire` tries Fire there.
Several go comma-separated, `?try=card:stoke,card:fire`, to try a combo.

## Commits: always leave a state you can roll back to

Commit after every meaningful change, so the history is a series of known-good
points and any one of them can be returned to.

- **What counts as meaningful:** a feature, a fix, a refactor, a batch of
  content changes, a docs update that stands on its own. One logical change
  per commit — don't bundle unrelated work, and don't commit every small edit
  on the way to one change.
- **Only commit a valid state.** `npm test` and `npm run typecheck` pass, and
  `npm run build` too for anything touching config, dependencies, `server/` or
  pages. Never commit something broken to save progress: finish it, or leave it
  uncommitted and say so.
- **Commit as each change is finished**, before starting the next — not all at
  the end of a session, which leaves nothing to roll back to in between.
- **Say what changed.** A short imperative summary line (72 characters or
  fewer), a blank line, then a body: what was added or changed, how behaviour
  differs, and anything someone rolling back needs to know (for example, the
  content files changed shape). End with the attribution line.
- **Stage files by name**, not `git add -A`, and check `git status` first.
  Never commit `.env`, `.output/` or scratch files. Undo anything a browser
  check left behind (an editor test that saved to `content/`) before
  committing.
- **Only your own work.** If the tree already has uncommitted changes you did
  not make, leave them out and mention them.
- **Commit on the current branch. Never push, rebase, amend or force** unless
  asked.

**When a file holds both your change and the user's uncommitted one** (they
edit content in the editor while you work), commit only yours without
touching theirs: build the file as HEAD plus your change, then
`git hash-object -w <that file>` and
`git update-index --cacheinfo 100644,<sha>,<path>` to stage it. Then prove
the *staged* tree is valid, not just the working one:
`git checkout-index -a --prefix=<scratch>/`, symlink `node_modules` and
`.nuxt` into it, and run `npx vitest run` there.

To roll back: `git log --oneline` to find the point, then `git revert <sha>` to
undo one commit while keeping later ones, or `git switch -c <name> <sha>` to
look at or continue from an older state.

## The one rule that matters

**`app/game/**` imports nothing from Vue, Nuxt, the DOM, or an asset file.**

It is plain TypeScript that runs in Node, which is why `npm test` can play
whole turns — draw a hand, spend energy, walk a path, run an enemy phase —
in 200ms with no browser. Keep it that way:

- Asset URLs live in `app/render/sprites.ts` (and floor backdrops in
  `app/render/backdrops.ts`), keyed by name. The game layer says
  `sheet: 'caden'`, never a path.
- The renderer reads state once per frame and never writes to it.
- The store holds the game object **outside** Vue's reactivity.

If you find yourself wanting `document` or an `import … from '*.png'` inside
`app/game`, the thing you are building belongs in `app/render` instead.

## Layout

```
app/game/            the simulation — no Vue, no DOM (see the rule above)
  rng.ts               seeded, serialisable randomness (mulberry32)
  state.ts             GameState, createGame, makeEntity, lookups (player,
                       enemies, allies, entityAt), aura/summon state
  actions.ts           the turn loop and every rule that mutates state:
                       resolveEffect, the enemy/ally step, auras, summoning,
                       taming, targeting (isValidTarget), movement, rewards
  effects.ts           the effect vocabulary: shapes, verbs (EFFECT_INFO),
                       amounts, describe*/nowText/previewAmounts
  stats.ts             BASE_STATS, stat modifiers, STAT_NAMES
  cards/               registries CARDS (player) and INTENTS (enemy cards),
                       types (Cost, Targeting, Rarity), energySpent
  entities/            the player's definition, the ENTITIES registry, clips
  gems.ts talismans.ts rewards.ts   registries and reward rolling; gems.ts
                       also gemMods/gemmedDef (a gem changing its card)
  shop.ts              shops: stock (rollStock), SHOP_PRICES
  auras.ts             AURAS (aura types, filled from content): a
                       mark's name, look (MarkLook) and fire flag
  telemetry.ts         GameEvent, record(), the run tally
  cues.ts              what just happened, for the screen and speakers: cue()
  sandbox.ts           trials: a run with one thing arranged (?try=)
  text.ts              numbers in rules text: {1}, {2.1} (see "Content")
  content/             schema.ts (zod), validate.ts, install.ts
  map/
    tiles.ts           tile letters, CHUNK_ROWS, ZONES (filled from
                       content), LAYOUT (where each floor lies),
                       floorRows/gateRowOf/zoneForRow/chunkOfFloor
    generate.ts        seeded chunk generator — the braid invariants live here
    world.ts           chunk cache, bounded to the current floor; stackAt()
                       is the single read path
    audit.ts           invariant checks, used by tests
    props.ts           PROPS (trees, a barn, a shop; filled from content)
                       and placeProps, which stands them in a chunk
    navigation.ts      walkability, reachable() (Dijkstra), findPath() (A*)
app/audio/           sound — synthesised, no files (see "Sound")
  synth.ts             recipe -> samples; pure, runs under test
  sounds.ts            SOUNDS, every sound by name; SOUND_FILES seam
  player.ts            sfx: Web Audio, unlock, mute, variation, limits
  cues.ts              soundsFor(cue): which sounds each cue makes
app/render/          canvas renderer — DOM, still no Vue
  iso.ts               projection, design units, DESIGN_W/H, ZOOM, FOCUS_Y
  juice.ts             takes new cues each frame: sound, numbers, flashes,
                       sparks, shake, hit-stop — and when a blow lands
  sprites.ts           SHEET_FILES registry, frameFor, placeholder art
  backdrops.ts         each floor's background picture, found by its name
  glyphs.ts            placeholder line art for cards and talismans
  marks.ts             a marked tile from its type's look: drawMark,
                       drawBadges, shapePath (the map and the editor)
  renderer.ts          frame loop, depth order, highlights, entities, marked
                       tiles (drawMarks), ally/summon rings, chips
app/stores/game.ts   bridge: raw game in, view snapshot out, tooltips
app/stores/editor.ts the content editor's draft, validation, save, "Try it"
app/pages/index.vue  the game screen: full-bleed map, HUD floating over it
app/pages/editor.vue the content editor (dev only)
app/pages/sounds.vue the sound board (dev only)
app/components/      MapStage (canvas), GameCard, HandBar, RewardModal,
                     ShopModal, TalismanRail (left edge), AllyRail (right
                     edge: allies, look at one, release it), EnemyTip,
                     TileTip, GroundLines
app/components/editor/  the editor's forms (Form*, FormProp for props), EffectList (nested for
                     auras), AmountInput, DeckBuilder (counts: the
                     starting deck, zone rosters), DeckSequence (an
                     enemy's deck, in order), pickers, Preview, Sprite
                     (also the ally rail's portraits)
app/components/dev/  SoundScope (a sound's waveform and spectrogram)
app/plugins/         content.ts (loads content before anything starts),
                     posthog.ts (analytics sink), audio.ts (first press
                     unlocks sound)
app/utils/           analytics.ts, contentText.ts ("Write it from the
                     effects"), editorProblems.ts
content/             the game's content as JSON — see "Content"
server/api/content.put.ts  the editor's save endpoint (dev only)
test/                runs in Node; setup.ts installs content/ first
sim/                 the fun simulator: bot (and synergy.ts, how it prices
                     a card for its deck), recorder, scorecard, experiments
                     (see "Simulator"); reports/ is generated, not committed
docs/                ART_SPEC.md (the brief for an artist), MARKETING.md
                     (the plan for finding an audience), FUN.md (research,
                     the fun scorecard, the simulator's findings), COMBOS.md
                     (cards that combine: families, mechanics, build order),
                     FUTURE.md (ideas set aside to come back to: props,
                     aimed Laters, reading the board, tilesets, balance)
legacy/              the original single-file prototype this grew from
```

## Map

An endless ribbon `MAP_WIDTH` (10) columns wide, generated in chunks of
`CHUNK_ROWS` (16). A cell is a stack of tiles written bottom-to-top as a
string: `'G'`, `'GGD'` (two ground, trail cap), `'GW'` (water), `'GRR'`
(rock), `''` (open air — the gap in a fork).

Letters are semantic, not visual. Zones supply the palette, so the Bog and
Cinderdeep look different while the generator reasons about ground and
trail.

**Three invariants are guaranteed by construction, not checked at runtime:**
the walkable ground is one connected landmass that forks and rejoins; the
trail through it is likewise continuous; no strand is narrower than
`MIN_STRAND` (3). `audit.ts` is the proof, run over 200 seeds in CI — not a
runtime guard. A generator that emits a broken world and catches it later
has still put a broken world on someone's screen.

If you touch `generate.ts`, run the tests. The two bugs found there both
produced *diagonal* trail steps, which are not connected under
four-connectivity. Watch for: shrinking a strand away from the column its
trail arrives on, and closing a fork gap by cutting into a branch's trail.

`MIN_STRAND` is 3 and `MIN_GAP` is 3: at ten columns a fork needs
`2 * MIN_STRAND + MIN_GAP` to fit, so the strand minimum is what buys both
narrower ribbons and wider voids. While a fork is open the edges facing the
void are pinned by `drift`'s `bounds` — they may retreat from it, never
advance into it. Without that the gap closed within a row or two and a split
barely lasted; with it, forks run to the chunk boundary.

The first and last row of every chunk are canonical (full width, trail
across the middle, at the zone's opening height), which is what makes a
chunk a pure function of `(seed, index)` — buildable, droppable and
rebuildable in any order.

**The map is finite, and only one floor of it exists at a time.**
The map is every zone once, in order; `zoneForRow` clamps past the end
rather than cycling. Each zone is a floor (`floorRows`: its first row to its
gate row) — simply its rows of the one continuous world, so the generator,
its invariants and every seed are untouched, and analytics still count rows
as depth through the whole run. See **Floors** below.

`World.setBounds(first, last)` bounds the world to the current floor:
`stackAt` returns open air outside it, and `contains(row)` says whether a
row is in play. Without a bound the world really did extend backwards for
ever: the renderer draws rows well behind the camera, and each one generated
chunk -1, -2 and on down — so the player could walk off the start of the map
into terrain that should not have existed. The generator itself is
unbounded and does not need to know; the bound belongs to the `World`, which
is why the chunk tests still work on raw `generateChunk` output.

**A zone is its chunks, so floors are as long as their zones.** Zones are
pure content (`content/zones.json`, in floor order): a name, a `palette`,
a `terrain` (how the generator shapes the ground) and 1–8 `chunks`. Each
chunk is 16 rows and says who spawns there (`enemies`, `density` of them),
who may stand on its last row (`guardians`, one chosen at random) and what
props stand in it (`props`; see **Props**).
`installContent` refills `ZONES` and calls `layoutZones`, which fills
`LAYOUT` — each floor's first row and first chunk, `floors`, `lastRow`,
`maxStack` — the same object for the life of the page, like the registries.
Nothing caches a floor's length: `floorRows`, `gateRowOf`, `zoneForRow` and
`chunkOfFloor` read `LAYOUT`. Zones are whole chunks, so a chunk belongs to
one zone and one floor, and the generator takes its zone from its first row.
Where two zones meet need not match in height: floors are played one at a
time, and the map test walks each floor on its own.

**Spawning chunk by chunk.** `ensureSpawns` draws a chunk's `density`
enemies from that chunk's own `enemies` (no zone-wide list). An enemy
marked `unique` spawns at most once a run (`state.uniques`), however it is
chosen. Guardians are placed by `placeGuardians` (see **Floors**). The old
`placed` (an enemy put mid-chunk for certain) is gone: a sub-boss is a
guardian on its chunk's last row.

**The four floors** (since 2026-10-11): **The Farm** (chickens and bugs;
the Cockatrice mid-floor, General Tso, a boss chicken who throws eggs at
range 4 and lays two Chickens, holding the way down), **The Bog** (dark
green and brown, much water; Slimes, Bugs, Spiders and Snapjaws; Super
Slimes mid-floor, which split into two Slimes that each split into two
Slimelets; the Bogmaw, now a guardian that drops Snapjaw seeds, holding the
way down), **Frostfell** (pale snow, its water drawn as flat ice — sunk 5,
no ripple, still not walkable; wolves, spiders and blue dragons; the
Ironshell mid-floor, the Frost Golem at the end; densities 8/9/10/10 and
a softened Golem, after the first draft lost 77% of runs there) and **Cinderdeep**
(charcoal ground, its water drawn as lava — still just water to the rules;
Ember Whelps, Magma Golems that set tiles burning, and dragons; the
Broodmother and the Wyrm mid-floor, the Warden, tougher at 64 health,
holding the way out).

Densities run from 6 on the first floor to 12 at the end of the last, chunk
by chunk (they were 4 / 6 / 8 a floor until enemies began waiting to be
approached, which made runs easier; see **Simulator**).
`ensureSpawns` populates a chunk once, when it lies on the current floor, so
a chunk straddling two floors would leave part of the second one empty.

**A fifth invariant: nothing is stranded.** Every walkable tile has at least
one neighbour within a layer, so there are no spires you cannot climb and no
pits you cannot leave. `strandedTiles()` counts the exceptions and the audit
fails on any. It is guaranteed by terracing: ground rises away from the
trail *one layer per column*, so a three-layer peak is a flight of steps
rather than a tower.

**A fourth invariant: you can always get there.** Connectivity alone is not
enough, because a step of more than one layer is a climb, so neighbouring
ground can still be a wall. `traversable()` walks the map the way a
character does and the audit fails without it. It is guaranteed by two
rules in the generator:

- Nothing is ever heaped on the trail. Ridges and peaks only rise beyond
  `spanHi`, one layer per column, so however dramatic the terrain gets
  either side, the trail is always a walk.
- Height moves at most a layer per row *and* `settle()` pulls it back to
  the chunk's opening height in time to meet the next chunk. Three places
  used to escape that and each produced a real wall: forks and merges skip
  `drift` entirely (so `settle` is applied to every row, not inside
  `drift`); the two banks of a fork are held within a layer of each other,
  so merging at the higher of them is still one step; and the *fallback*
  merge — the one that closes a fork that can no longer be held open —
  merges already-drifted strands, so its height is clamped against the
  banks as they were, not as they became.

## Props

Things standing on the map — trees, a barn, a shop — are content:
`content/props.json` gives each an id, a name, a `type` and a picture (a
cell of a sheet, `footprint` and `offsetY`, like an enemy's; the `props`
sheet is `props.png`, 5 × 2). Each zone chunk lists its `props`: which
one, `frequency` (the chance each tile it may stand on gets one, 0–1) and
an optional `max` for the chunk. A frequency of 1 with a max of 1 is
exactly one, somewhere — that is how each floor's last chunk gets its
shop. The two types:

- **`obstacle`** blocks its tile. `World.walkable` says no, so walking,
  paths, knockback (a slam, like a wall), spawning, summoning, leaps and
  marks all keep off it with no rule of their own. Hovering one names it.
- **`shop`** is walked onto to trade (see **Coins and shops**).

**Placed by the generator** (`placeProps`, called at the end of
`generateChunk`), on a stream of its own (`hashSeed(seed, index, salt)`),
so a chunk is still a pure function of (seed, index) and the ground of
every seed is untouched; `Chunk.props` runs parallel to `rows`, and
`World.propAt` reads it. Each entry in turn walks its candidate tiles in a
shuffled order, rolls its frequency on each, and stops at its max.

**A sixth invariant: an obstacle never cuts anything off.** Props never
stand on a chunk's first or last row (the seams stay open), and an
obstacle never on the trail. It is placed only if every tile that could
be walked to from the trail before — four ways, ground or trail, a layer
at most — still can after; otherwise that tile is skipped. The trail is
continuous and never blocked, so the whole floor stays one walk.
`test/props.test.ts` proves it with oaks at frequency 1 in every chunk over
60 seeds.

The renderer draws a prop straight after its tile's stack (`drawProp`),
standing on the tile top as drawn, so it hides what is behind it, is hidden
by what is in front, and goes down with the land under F and S. The editor
has a Props tab (`FormProp`, previewed on a tile by `Standing` with
`still`), a props list on each chunk, and the zone map marks obstacles.

## Floors

A run goes down through the zones in order, one floor each, like the levels
of a dungeon. `state.floor` is the zone's index.

- **A floor ends at its guardian.** `placeGuardians` runs as each chunk is
  populated: if the chunk names `guardians`, one (chosen on its own stream,
  `hashSeed(seed, chunkIndex, salt)`, and with no dice when there is only
  one, so nothing else in the seed moves) stands on the trail of the
  chunk's last row, and a `Gate` is recorded. The gate of the floor's last
  chunk is `final`: when its guardian dies, `dealDamage` calls `openPortal`
  on its tile. Any other chunk's guardian is a **sub-boss**: it sleeps,
  wakes and closes in the same way, and its fall opens nothing. A last chunk
  with nobody to stand there — none named, or all disabled — has its portal
  open from the start. Every floor has a guardian now, the last too: the
  Warden holds Cinderdeep's way out.
- **A portal is an aura layer** with `portal: 'down' | 'out'`: white, no
  effects. `ageAuras` never ages it out. It takes only the player:
  `triggerTile` sets `state.descending` when he steps on, *before* the
  once-per-round guard, so stepping off and back on still works. Allies and
  enemies walk over it.
- **`tick` carries him down** first thing after clearing the fallen.
  `descend` either wins the run (the `out` portal of the last floor — the
  only way to win; `checkEnding` only knows defeat) or calls
  `enterFloor(next)`, heals him to full, records progress and calls
  `beginTurn`. That is a
  fresh turn: the unspent hand is kept and topped up like any other turn's,
  and the floor left behind gets no enemy phase.
- **`enterFloor`** bounds the world, puts the player at `arrivalOn` (on the
  trail, `START_ROW` rows in) and his allies on the nearest free tiles
  within four steps — any that do not fit are left behind — and clears the
  old floor: enemies, auras (running every mark's `exit` first), hits,
  gates, shops, queue, and which chunks were populated (so entering the
  same floor again, as a zone trial on the first floor does, populates it
  afresh). What he carries stays: deck, hand, health, coins,
  talismans, pending rewards, and his and his allies' Laters. Tests use it
  to start on any floor.

- **The floor collapses behind the player** (`dropGround` and
  `crackGround`, `state.ground`), so a safe corner to cycle the deck in does
  not stay one. After `collapseDelay` (1) turns on a floor, rows crack from its
  back edge each turn, and fall as the next turn begins — the very first
  thing `beginTurn` does. **How many: half the rows behind him (rounded
  down), or `collapseRows` (3) if that is more** — the user's rule, so
  getting ahead never buys many turns of rest. Half never reaches his own
  row; only the minimum can crack the ground he stands on. Both numbers are
  stats, so a talisman or boon can slow it; `collapseRows` 0 turns it off.
  **The last `LASTING_ROWS` (9) rows of a floor never go**, guardian alive
  or dead — also the user's rule, so the fight at the end has ground under
  it (see **Simulator** for what it did without).
  - **Whoever is on it falls too.** For the player that is the end of the
    run (`lastHitBy` is `COLLAPSE`). An enemy leaves nothing: no kill, coins,
    reward or `onDeath`. Marks and shops go with their tiles.
  - **Gone means out of bounds**: the world's bounds close up behind it
    (`setBounds`), so walking, paths, marks and pushes know with no rule of
    their own. `landAt`/`propOn` still read the land as generated, which is
    only for drawing it as it falls.
  - **The way down is never lost**: a final guardian that falls with the
    ground, or a portal whose tile goes, opens it at the guardian's first
    post (`Gate.col`), on the last row, which never goes.
  - **On screen:** crack lines are two screen pixels wide at 50%
    opacity, at the user's request (`drawCracks`). The renderer drops the tiles itself, from the `collapse`
    cue (`fallOf`). A red panel and END PHASE AND FALL warn him while he
    stands on cracked ground, and hovering a cracked tile says so.
  - **Tests** whose player stands still for more than `collapseDelay` turns
    hold the floor with `state.ground.turns = -Infinity`.

The HUD's ROW is floor-relative (`view.row` of `view.lastRow`), with FLOOR
n/N beside it. The renderer snaps the camera rather than easing it when the
player moves more than 12 rows at once — otherwise the arrival swept across
a floor that no longer exists.

## Title screen

A plain visit to `/` opens on the title (`store.screen === 'title'`): the
logo (`assets/attract/logo.png`) and START over a world of its own. Any
`?seed=` or `?try=` skips it and goes straight into play, so the editor's
Try it and bug-report links work as before.

- **The world behind it** (`nextTitleZone`) is a throwaway game: a random
  floor on a random seed, `enterFloor` then `ensureSpawns` down every chunk.
  No turn ever begins (it stays in `refresh`), so the clock only animates
  it; `frame` returns before `sync`, so there is no view, no HUD and no
  analytics, and its `run_started` and spawn events are thrown away.
- **The renderer's `tour`** drifts the camera down that floor from a few
  rows before one of its enemies (`TOUR_SPEED`, 0.7 rows a second). While it
  is set, Caden is not drawn, neither are the bars and chips, and `pick`
  returns nothing. The drift is clamped a screen's reach inside the floor
  (the rows above and below the focus, plus the tallest stack), since past
  its first and last rows there is only open air — unclamped, it drifted
  off the end of the floor into nothing.
- **Every 8 seconds** the page fades to dark and swaps in another floor.
  Each world is a new `store.run`, so `MapStage` remounts.
- **START** is `store.start()`: a fresh run on the first floor.
- **The map waits for a world:** `MapStage` mounts before its page does, so
  it is shown only once `store.run > 0` — the title once broke with "game
  not started" for exactly that.

## Turn loop

1. **refresh** (`beginTurn`) — first the cracked ground falls, with him if
   he is on it (see **Floors**); then a new round: auras and summon
   lifetimes count down (`ageAuras`, `ageSummons`); block clears, energy
   and movement reset, the hand is topped up to `handSize` (cards left over
   are kept, not discarded); boons and trails count down (`ageBoons`,
   `ageTrails`); the player is hit by any marked tile he starts on; every
   ally, and every enemy whose fight has begun, telegraphs the next card of
   its deck, in order (see **Enemy decks**) — an enemy not yet approached
   shows nothing. Synchronous; not a state you wait in.
2. **player** — play cards, discard cards for movement, walk.
3. **enemy** (`endPlayerPhase`, then `tick`) — anything standing on a
   marked tile is hit; then allies, then enemies, play the card they drew,
   one effect per queue entry (`{ entityId, cardId, index }`), so an
   `advance` plays out before the `damage` after it lands. Each acts
   against its `nearestFoe`, chosen as each effect resolves. A creature's
   block falls on its first entry.
4. repeat until the player falls or takes the way out of the last floor.
   A portal leaves the loop mid-phase: see **Floors**.

`tick(game, dt)` is the only function that advances the clock. It moves
characters between cells, steps animation frames, and pulls the next enemy
off the queue once the previous one finishes — which is why a non-looping
clip's *duration* is load-bearing: `isBusy` waits on it and it paces the
enemy phase.

**The hand is kept between turns.** Whatever is not played or thrown away
for steps stays in hand, and the refresh only draws back up to `handSize`,
so a combo can be held until its partner turns up. Each card is a choice
of three: play it, keep it, or trade it for a step. So END PHASE is always
offered at bottom right, and while cards remain a second button, *DISCARD
ALL: +n MOVE*, trades the whole hand in (`discardAllForMovement`, worth
exactly the same as discarding each card by hand — a test pins that).
(It used to be one button whose mode depended on an empty hand, when the
hand was thrown away every turn.)

**The player phase ends itself** once there is nothing left to spend: an
empty hand and no banked movement. With cards kept in hand it never ends by
itself — keeping them is a choice, made by pressing END PHASE. It waits for
animations (`isBusy`), for any won reward to be claimed and for an open
shop to be left, since those are still something to do. `tick` handles it, so the END PHASE button is for leaving
early rather than for finishing.

**Movement is a stat.** Each refresh restores `movePerTurn` (3), and cards,
gems and talismans raise it like any other stat (Wayfarer Boots: +1).
Discarding a card is the fallback for when that runs short, worth a flat
step (`MOVEMENT_BY_RARITY`, now 1 across the board) so a card is never more
use thrown away than played. This replaced an earlier design where discards
were the *only* source of movement; that made running past every fight too
easy, so don't swing it back without the engagement rules below.

**Every step costs one, next to an enemy or not.** There used to be a zone
of control: a step away from a tile next to an enemy cost `disengageCost`
(1) more. It was removed because players could not see it: they discarded
a card for a step, then could not take it. Don't bring it back without
something on screen that shows the price before the card is spent.
`navigation` still takes an optional `stepCost` (so `reachable` is
cheapest-first and `movePlayerTo` charges `pathCost`), but nothing sets it.

Two rules keep fights from being skippable:

- **Enemies close in.** Most enemy cards open with `advance`: an enemy
  three tiles away walks up and hits you (or your nearest ally) in the same
  turn.
- **Guardians end each floor.** A zone's last chunk may name `guardians`,
  one placed on the trail of its last row (`gateRowOf`) — always a
  canonical, full-width row, and the last row that exists. There is no barrier: nothing lies past
  it, and the way down is a portal that opens only where the guardian falls
  (see **Floors**). A guardian **keeps its post until it wakes**: its
  `advance` does nothing while `Gate.awake` is false. It wakes when the
  player comes within `GUARDIAN_WAKE_ROWS` (5) rows of the end of the floor
  (`watchGates`, on each of his steps and each refresh), or when something
  hits or shoves it (`wakeGuardian`). Each gate wakes on its own, so a
  sub-boss wakes as the player nears the end of its chunk. Waking cues `guardian`: a "dun, dun,
  DUNNN" (`doom`), a red ring, a shake, and a red banner naming it (the store
  reads it off the cue feed as `announce`). Then it closes in like any
  enemy, so its portal opens wherever it falls. Every guardian's deck has an
  advance (a test pins that). Guardians always carry a talisman,
  and use the dark column of the enemies sheet. `ENEMY_IDS` excludes them;
  `GUARDIAN_IDS` lists them.

## Content

Cards, enemy cards, enemies, gems, talismans, aura types, props, zones (all of them:
name, colours, terrain, chunks) and the starting deck are **JSON in `content/`**,
not code. What stays in code: the effect verbs (`resolveEffect`), the
player's definition, sprite sheet files and glyphs. The editor can add a
zone (a copy of the last floor), delete one (never the last), and move it
earlier or later — the file's order is the floors' order.

**The flow.** `app/plugins/content.ts` fetches `/content/<file>.json` (Nitro
serves the folder via `publicAssets`) and calls `loadContent`, which
validates and then `installContent`s. Tests do the same from disk in
`test/setup.ts`. `app/game` never fetches: it is handed content, which is
what lets the source become a server later.

**Fetched, not imported, on purpose.** A static JSON import puts the file
in Vite's module graph, so every save from the editor would hot-reload the
page under it and lose its place. Served files are outside the graph.

**The registries are refilled in place.** `CARDS`, `INTENTS`, `ENTITIES`,
`GEMS`, `TALISMANS`, the `*_IDS`/`*_POOL` arrays, `STARTING_DECK`,
`DEFAULT_REWARD_CONFIG.gemWeights` and the `ZONES` spawn fields are the
same objects for the life of the page; `installContent` clears and refills
them. Never reassign one — modules that imported it early would keep the
stale copy. A second install (the editor's "Try it" with a draft) simply
wins.

**`enabled`** is applied only in `installContent`: a disabled item stays
defined (anything holding one keeps working) but drops out of `REWARD_POOL`,
`GEM_IDS`, `TALISMAN_IDS`, `ENEMY_IDS` (spawns filter zone rosters through
it) and `GUARDIAN_IDS` (a floor whose guardian is disabled has its portal open
from the start).
With everything enabled the rng draws are exactly as before, so seeds
replay unchanged.

**Validation** (`content/validate.ts`) is one function used by the game,
the tests and the save endpoint: zod for shape (`content/schema.ts`), then
cross-checks — unique ids, decks and the starting deck name things that
exist and are enabled, zones match the code's zones, and warnings for verbs that do nothing for their side. Errors stop
the game loading and the editor saving; warnings don't. `npm test` asserts
the committed content has **no errors and no warnings**.

**The editor** (`/editor`, dev only): a tab per file, a form per item, and
a live preview drawn with the game's own `GameCard`, sprite crop and HUD
panels. It keeps a draft in a Pinia store, validates on every change,
and saves changed files together through `PUT /api/content` (re-validated
server-side; nothing is written if anything is an error). Files are written
pretty-printed in schema order so git diffs are line by line. Ids are
editable only until first saved. "Try it" installs the draft — saved or
not — and starts `/?try=kind:id` (`sandbox.ts`); each of a zone's chunks has
its own "Try from here". The route is removed from
production builds (`pages:extend` hook) and the endpoint 404s there.

**The zone map** (`editor/ZoneMap.vue`, in a zone's preview) shows the
floor from above as the game's own code builds it — the generator,
`ensureSpawns` walked chunk by chunk as a run would, guardians, props, shops and
portal — on a seed you can change or re-roll. It installs the draft
(`installDraft`, only when there are no errors) and redraws a moment after
each edit. The first floor is exactly what `?seed=N` plays; a deeper floor
is one roll of its dice, since in a run the floors before it have used
some of them.

**Numbers in text.** A card's or enemy card's text may write `{1}` for its
first effect's number and `{2.1}` for the first effect inside its second (a
mark's tile effects — `effects`, then `enter`, then `exit` — a burst's, or
a Later's). A mark's or a Later's own number is its rounds, a burst's its
radius, a summon's its health. Only the number is filled in; the author
writes the verb ("Heal {1}", "knock it back {2}"), and nothing is ever
evaluated. `game/text.ts` does it:

- **Printed** everywhere but the hand — rewards, shop, editor: the card's
  own number, "5X" for X, "your block" for other scaled amounts.
- **Live in hand** (`handText` in actions.ts, via the store's `CardView.text`):
  what playing it now comes to. Damage adds power and `damageBonus`, block
  adds `blockBonus`, X is what it would spend, and power gained earlier on
  the card counts — the same bonuses `resolveEffect` adds. High ground is
  left out; it depends on the target.
- **Coloured by what it measures** (`unitOf`, drawn by `RulesText.vue` on
  the card, its tooltip and the enemy tooltip): damage red, health green,
  block blue, power and energy yellow, movement cyan, the rest plain white
  — the colours the HUD and the floating numbers already use — bold, with
  a hard 1px ink drop shadow. Colour says what a number is, so nothing
  marks one the hand has raised (the part still carries `change`). The
  enemy tooltip keeps them regular: Silkscreen's real bold (`@fontsource`
  700) fills in the 4, and a faked one smears, hence `font-synthesis:
  none`. Don't load Silkscreen 700 as "Silkscreen": every `<strong>` and
  heading in the HUD would change with it.
- **Enemy tooltips** read intents live with the enemy's power
  (`intentText`), and drop the "(+N power)" note once the text shows its
  damage as a token.

**If you change a bonus in `resolveEffect` or `burst`, change
`liveNumbers` in text.ts to match.** `test/text.test.ts` plays every card
at an enemy with power and Whetstone and checks the damage dealt equals the
damage shown, so a drift fails there. A broken token is a validation error;
gem and talisman text is shown as written, so braces there are one too.
`text.ts` knows only effects, not the game, because the save endpoint runs
the validator on the server.

## Enemy decks

An enemy's behaviour is data: `deck` on its entry in `content/enemies.json`
lists card ids from `content/enemy-cards.json`. **It plays them in order,
one a turn, and loops** (`drawIntent`, `Entity.deckAt`), so a deck is a
pattern the player can read — a buff, then block, then the big hit — and
the tooltip shows the next two after the one it is showing
(`upcomingIntents`). The editor edits it as numbered turns
(`DeckSequence`).

- **Its fight begins when a foe first comes within `ENGAGE_RADIUS` (8)**
  (`engage`, `Entity.engaged`; a guardian not until it wakes). Until then
  it shows and plays nothing, and its deck waits at the top, so "turn one"
  is the first turn of the fight. Summoned and tamed creatures begin at
  once. This matters for balance: enemies used to play every turn from
  anywhere, and a far-off Spider stacked power before it was ever met.
  Waiting made runs easier (56% to 67% won on `final`); playing in order
  alone made them a little harder (48%).
- **A lost card** (`"lost": true` on an enemy card) is played once and
  skipped from then on (`Entity.spent`, positions in the deck). A deck of
  nothing but lost cards runs out and the creature stands idle; the
  validator warns.

There are no enemy stats for speed, reach or damage — each card carries them:

- `advance n` walks up to n tiles toward its foe, stopping as soon as the
  card's `range` reaches — a spitter does not walk into melee.
- `damage n` lands only if the foe is within `range` when it resolves, and
  adds the enemy's `power`.
- `block`, `heal` and `power` apply to the enemy itself.

Its **foe** is `nearestFoe`: the nearest of the player and his allies. The
same cards are played by **allies** (tamed or summoned creatures keep their
deck), against the nearest enemy — so **enemy card text must be worded
without "you"** ("Runs up to 6 closer", not "toward you"); the validator
warns on "you". `resolveEffect` is the same function the player's cards go
through, with an `actor`; verbs only the player has (`movement`, `energy`,
`draw`, `step`, `tame`, `mend`) are no-ops for an enemy. A new behaviour is
a new card and a line in a deck.

## Stats, and why nothing reads a constant

`game/stats.ts` holds `BASE_STATS` — every number the run is built from:
`maxHp`, `handSize`, `maxEnergy`, `blockPerRefresh`, `damageBonus`,
`movementBonus` and so on. **Nothing reads those directly.** Everything goes
through `stat(state, key)`, which resolves the base plus every `add` from
every held talisman, times every `mul`.

That is what makes a talisman pure metadata: `{ stat: 'handSize', add: 1 }`
changes the hand without a branch anywhere. When you add a value someone
might want to modify, put it in `BASE_STATS` rather than inlining it.

`highGround` (base 0, so off) is extra damage per layer a blow's attacker
stands above its target — the map has height, and this is the one rule
that reads it. The player's value comes through `stat`, so a talisman can
raise it; enemies use the base. The simulator found +1 or +2 made runs
easier and spikier, not better, so it stays off until something is built
around it (see docs/FUN.md).

`keepBlock` (base 0) at 1 or more makes the refresh keep the player's
block instead of clearing it, with `blockPerRefresh` on top — Entrench, as
a boon, for a few rounds.

`syncStats` runs after the talismans change; it is what hands over the extra
health when `maxHp` goes up instead of leaving a dent.

## Effects

Cards, enemy cards, gems and talisman triggers all describe what they do
with the same tagged objects from `game/effects.ts`, and `resolveEffect` in
actions.ts is the only place that knows what any of them do. A new gem or
card is data; a new verb or shape is code (checklists at the end).

**Seven shapes.** A **simple** effect is `{ kind, amount }` with a verb
from `EFFECT_INFO`: `damage`, `block`, `loseBlock`, `heal`, `power`,
`losePower`, `thorns`, `movement`, `energy`, `draw`, `step` (Leap),
`advance`, `tame`, `mend`, `push` (Knockback), `pull`, `prolong`, `pulse`,
`echo`, `command`, `discard`.
**Aura** is `{ kind: "aura", rounds, type, effects: [simple...],
enter?, exit?, radius? }`, `type` naming an aura type (see **Aura
types**).
**Summon** is `{ kind: "summon", entity, amount, rounds? }`. **Area** is
`{ kind: "area", radius, colour, affects?, effects: [simple...] }`.
**Later** is `{ kind: "later", rounds, effects: [simple...] }`. **Boon** is
`{ kind: "boon", stat, add?, mul?, rounds }`. **Trail** is `{ kind:
"trail", rounds, mark: aura }`. Code tells them apart with `isAura` /
`isSummon` / `isArea` / `isLater` / `isBoon` / `isTrail`; content validates
them with a zod discriminated union.

**Who an effect lands on.** Every effect is played by an actor. `damage`
hits the actor's target (never its own side); `block`, `loseBlock`, `heal`,
`power` land on the actor; `movement`, `energy`, `draw`, `step` only mean
something for the player; `advance` only for an enemy or ally; `tame`,
`mend`, `push` and `pull` act on the targeted creature. `EFFECT_INFO[kind]` records which side
each verb works for (`player`, `enemy`) and whether it can go on a tile
(`tile`); the validator warns about a verb on the wrong side.

**Amounts.** A number, or `{ "of": source, "times"?, "plus"? }` worked out
from the *actor* (`amountValues`) at the moment the effect resolves — after
the earlier effects on the same card, so Guard-then-"damage equal to your
block" counts the new block. Rounded down, never below zero: direction
belongs to the verb (Block gains, Lose block spends), which is why there is
no negative block. Deliberately data, not a formula string — content may
come from a server one day, and an evaluated string is code; a test pins
that a string is refused. Sources: `block`, `health`, `missingHealth`,
`power`, `energy`, `hand`, `x`, `auras` (tiles of the amount's `aura`
type within `AURAS_WITHIN`, 3, of the actor, whoever laid them; the
values hold a count per type) and `allies` (the
player's living allies; 0 for anyone else) and `moved` (tiles the player
has walked this turn — not leapt or shoved — counted in `movePlayerTo` and
reset by the refresh). For a played card, `energy` and `hand` are
*after* paying for it and removing it from the hand. An enemy has no energy
or hand (always 0), and its block falls as it starts to act, so "its block"
is only what that card gave it — the validator warns about both. Bonuses:
damage adds `power` and `damageBonus`; `loseBlock` takes no `blockBonus`.
**Power is counted once**: a blow worked out from power (`{ "of": "power"
}`, `readsPower`) does not add power again, in `resolveEffect`, `burst`
and `liveNumbers` alike — so Power Strike deals 3× power, as it says.
`nowText` / `previewAmounts` simulate a card in order to show the live
"Now" value on cards in hand and in an enemy's tooltip.

**X cost.** `cost` is a number or `"X"`: the card spends all your energy
(`energySpent`), is playable at 0 (`minimumCost`), and its effects — and
its gems' — read what it spent as `{ "of": "x" }` (carried on `Play.x`).
Not `energy`: the cost is paid before effects resolve, so energy is 0 by
then; that is why X is its own source. X is 0 everywhere else, and the
validator warns on each misuse and on an X card that never uses X.
`card_played` records `energy`. Text reads it the printed way: "Deal 4X
damage".

**Auras.** An aura marks a tile — the card's target, or with no target the
actor's own (an enemy or ally with no foe marks nothing) — and whoever is
on it gets the listed simple effects as if they played them on themselves
(Damage hurts them; no bonuses). Leap, Advance, Tame, Mend and
an aura in an aura are refused on a tile. Amounts and rounds are fixed when
the mark is made, from its maker (so "Fire X" keeps its X). State:
`state.auras` (by `row,col`, a list of `AuraLayer`s — marks stack as
layers with their own colour and rounds) and `state.auraHits`. A tile
hits an entity when it steps on (`tick`, as a step completes), as that
entity's turn begins, and at once when marked while occupied — **at most
once per round per tile**, so crossing fire burns once, standing in it
burns every round, and pacing a healing tile heals once a round. Enemies do
not path around marks, on purpose: fire is a way to route them. A
cell-targeted card that only marks may target an occupied tile; one that
leaps still needs an empty one. Drawing is the type's look (see **Aura
types**). Hovering a tile (`TileTip`) or a creature on one lists each
mark as its type's name, its effects and rounds left ("Fire: take 3
damage · 2 rounds"), never the card that made it.

**Auras were called terrain** until the user renamed them: the effect kind
is `aura`, its types are `content/auras.json` (the Auras tab), and code
says `AuraEffect`, `AuraLayer`, `state.auras`, `aurasAt`. A zone's
`terrain` (how its ground is shaped) is a different thing and kept its
name. `mark` is still the word for one aura laid on one tile (`MarkLook`,
`drawMarks`, a trail's `mark`).

**Aura types.** What a mark *is* — Fire, Oil, Spring — is content,
`content/auras.json`, with its own editor tab: a name, an optional `text`
(what it is for, shown on the tooltip when the mark itself does nothing;
a type with text may be laid with no effects, as oil is), `fire` (counts
as fire, below), and a `look`. Every aura names one (`type`),
and the layer it lays copies the type and its colour, for cues and
tooltips. The card still says what the tile does and for how long, so
Kindle and Wildfire are both Fire with different damage. A mark naming a
type that is not there (a test's own card) is drawn plain and is not fire;
the validator refuses one in content.

- **The look** (`MarkLook`): colour, shape (circle, square, diamond,
  triangle, hexagon, star, cross, ring), size, height, spin (turns a
  second), bounce speed and height, particles and their height and colour,
  border thickness and colour. `DEFAULT_LOOK` is how every mark looked
  before looks existed. `render/marks.ts` draws it — a faint stain of the
  shape on the tile, the plate floating over it with drifting highlights
  and a rim, a glow joining them, motes rising — and both the renderer and
  the editor's live preview (`MarkPreview`) call it, so the tab shows what
  a run draws. Shapes lie flat at the tile's 2:1 proportions and spin on
  the ground (`shapePath`).
- **Several marks on one tile**: the newest is drawn in full, and up to
  `MAX_BADGES` (4) others stand round its front as small copies of their
  own shapes in their own colours (`drawBadges`); past that a count says
  how many. The user chose this over stacking plates, laying them side by
  side or taking turns; the tooltip lists every mark.
- **Reactions** (`reactions` on a type, data, in `markTile`): what a mark
  does when it meets another type on a tile, **whichever was laid first**.
  `spreadsThrough` takes the whole connected patch of the other at once
  (`spreadAcross`, a four-way flood fill) and uses it up, and the other way
  round a mark laid where something spreads through it catches as a copy
  of the longest-lasting one it met (`catchFrom`). `removes` takes the
  other off (and a mark it removes is never laid on it), `cancels` takes
  both, `refuses` is not laid there. The last three are settled per tile
  before anything is laid (`meet`), so nobody is hit by a mark that is gone
  the same instant. The validator wants the other type to exist and not to
  be itself. Fire and oil are one reaction: Fire `spreadsThrough` Oil.
- **Spreading** (`spread`, 0..1 on a type): once a round, right after marks
  count down (`spreadAuras` in `beginTurn`), each mark of the type may
  creep onto each walkable neighbour without one, a copy with a round
  less, so a spread dies out. It meets what is there like any mark laid.
  The roll is its own stream (`hashSeed(seed, SPREAD_STREAM, turn, tile,
  direction)`), so a type that does not spread moves nothing in any seed.
  Like fire, spreading has no side: it reaches the player too.
- **Poison** is the first type built only from content: a purple hexagon
  that spreads (0.25), laid by Toxic Spill (2 damage a round for 3 rounds).
  Fire `removes` Poison, so a fire burns it away.

**Enter and exit.** A mark may also carry `enter` and `exit` lists (and
then its `effects` may be empty; the validator wants at least one of the
three). `enter` lands once as a creature arrives: a step, push, pull or
leap (all of which end in `triggerTile`), or the tile being marked under
it. `exit` lands once as it leaves, and also when the mark runs out or the
floor ends beneath it (`emptyMark`), so a buff is always taken back.
`crossMarks` keeps `AuraLayer.inside`, the ids that got the enter; only
layers with enter or exit carry it. Unlike `effects` there is no
once-a-round guard, so pair a gain with an exit that takes it back:
Rallying Ground is +1 power on entering and Lose 1 power on leaving, which
the card text reads as "whoever stands on it deals 1 more damage".

**No aura is special in code.** There is no "counts as fire": what heats,
lengthens, wards, prolongs, pulses or counts the marks of a type *names*
that type, and Fire is simply the type those cards and talismans name
(Fire, Wildfire and the Whelp's Scorch lay it). The user asked for this so
that Poison, or anything new, can have its own talismans and boons as
content. An aura has no side: anything that does any of that works on
every mark of its type, whoever laid it — the Whelp's under you as much as
yours under them — and a death by a mark is credited to whoever laid it.

- **Oil** (the type `oil`) does nothing alone, and may be a mark with
  no effects (its type has `text`). Fire lit on an oiled tile spreads
  across the whole connected slick at once, each oiled tile burning and
  losing its oil; oil poured on a burning tile catches, and the fire takes
  the whole slick it now touches, old oil included, as a copy of the fire
  it met: its damage, its rounds left, and whoever lit it, for the kill
  credit. All of it is the one reaction above, not code.
- **The aura stats** (`AURA_STATS`) are `auraDamage` (0),
  `auraMultiplier` (1), `auraRounds` (0) and `auraWard` (0), **kept per aura
  type**: a talisman modifier or a boon of one names its type (`{ "stat":
  "auraDamage", "aura": "fire", "add": 1 }`), and `stat(state, key, aura)`
  counts only the modifiers that name that type. A mark's hit is (its damage
  + its type's `auraDamage`) × its type's `auraMultiplier`, **worked out as
  it hits** by `auraHit`, so heat reaches marks already down; at the base
  stats it is the damage itself. `auraRounds` is added as a mark of the type
  is laid. At `auraWard` 1 or more that type's damage does not hurt the
  player (only the player: allies and enemies still take it). They read in
  the aura's own name (`statName`): "+2 FIRE DAMAGE", "protection from
  poison".
- **`prolong` and `pulse`** are verbs for either side, each naming an aura
  (`aura` on the effect; `EFFECT_INFO[kind].aura`). Prolong: every mark of
  the type on the floor lasts N rounds longer. Pulse: every mark of the type
  hits whoever stands in it now, through `auraHit` plus N, credited to
  whoever laid it — a hit on top of the round's, which it neither uses up
  nor needs. Neither can go on a tile. (They were Rekindle and Flare, fire
  only.)
- **Naming an aura is checked.** The validator wants an existing aura type
  on Prolong, Pulse, an `auras` amount and an aura stat, and refuses one on
  anything else (`checkAuraNames`, walking every effect however deep). The
  editor shows an aura picker (`AuraPicker`) in exactly those places.
- **`layerEffects(state, layer)`** is a mark's effects as they would land
  now. The rules (`applyTile`), the tile tooltip and the bot all read
  through it, so what the tooltip says is what the tile does.

**Knockback and pull.** `push` knocks the targeted creature back from the
actor, `pull` drags it in, a tile at a time (`shove`), for either side.

- **How it moves.** Each tile goes the way that moves it most: the longer
  of the two directions between them, then the other if that is blocked. It
  steps by walking's rule (`canEnter`): walkable, empty, at most a layer up
  or down.
- **Pull** stops beside the actor.
- **Slam.** A push stopped short takes `slamDamage` (a stat, base 2) for
  each tile it had left. The wall, the map's edge or a creature it hits all
  count, and a creature it hits takes the same, whichever side it is on.
  The damage arrives as `via: 'slam'`.
- **Guardians move like anything else**, and being shoved wakes them.
- **Where it lands is decided at once.** `row`/`col` move now and the
  `motion` only carries the picture, so the rest of the card sees it where
  it landed. `play.target` follows it: Grapple Hook pulls, then hits.
- **Marks** on the landing tile go off when the motion ends, like a step's.
  Tiles crossed on the way are not triggered.
- **Cue.** It pushes a `shove` cue. The juice shows dust on a push, a
  dashed tether on a pull, and a ring and shake on a slam.
- **Ranged or not** is judged by distance when the blow lands, so a far
  card played on something adjacent — or just pulled in — swings rather
  than throws.

**Thorns.** `thorns` N (either side, and on a tile) adds N to the actor's
`Entity.thorns`. It is like block: it stacks, and falls when block does —
at the player's refresh (Entrench keeps block, not thorns) and as a
creature starts to act. `dealDamage` ends with `strikeBack`: a hit that
arrived as a `blow` or `burst`, from a living source within 1 tile that is
not the target itself, is answered with `thorns` damage to that source,
`via: 'thorns'`, with no power or bonuses. It answers every hit, not every
card (two damage effects, two pricks), whether block took the hit or not,
and even on the killing blow. Tiles, slams and Laters carry a `source` only
for kill credit, so `strikeBack` goes by `via`, not by the source; and
thorns never set off thorns, so two thorned creatures cannot trade for
ever. The juice holds the prick back until the blow that set it off lands
(`impactOf`, keyed on the hit's `by`). On screen: a red THRN chip beside the
player's block, red spikes along a creature's health bar, a THORNS line in
its tooltip, "+N THORNS" as it is gained. Briar Guard is the sample card.

**Echo.** `echo` N (the player's only) makes the next N cards he plays
this turn each happen twice (`state.echo`, cleared by the refresh). In
`playCard` the whole card resolves twice, its gems too; X is spent once and
both times read the same X; `cardPlayed` triggers fire once. The hand's
live numbers do not show the doubling.

**Discard.** `discard` N (the player's only; it may go on a tile, in a
burst or in a Later) takes N cards out of his hand to the discard pile,
**for no movement**: a price, or a way to sift a hand. Two modes:

- **`"random": true`**: they go at once, by `state.rng`. Only Discard may
  carry `random`; the validator refuses it on anything else.
- **Otherwise he chooses.** What he owes waits in `state.mustDiscard`, and
  `holding()` holds play until `discardChosen` is given exactly that many.
  Read it through `discardsDue`, which caps it at the cards he holds, so an
  empty hand owes nothing and later draws are never owed.
- **The rest of the card waits.** `carryOut` plays a card's effects (its
  gems' too, twice if echoed) and stops wherever a choice is owed, leaving
  what is left in `state.paused`; `resumeCard` goes on from there. So
  "discard 2, then block equal to your hand" counts the smaller hand.
  `cardPlayed` triggers fire once, at the very end. A leap through a portal
  does not go down until the choice is made.
- **Owed outside his phase** (a Later, an `enemyDefeated` trigger in the
  enemies' turn), it comes up as his next phase begins, after the draw.
- **On screen** he chooses in the hand itself (`HandBar`): a click stamps a
  card, and nothing goes until he confirms. Owing the whole hand comes up
  already picked and only wants confirming. The picks live in the store
  (`givingUp`), never in the rules.

An effect's extra fields (`aura`, `random`) have to survive `fixAmounts`
and the places that fix a mark's, trail's or burst's amounts: spread the
effect, don't rebuild it as `{ kind, amount }`. Prolong in a Later once
lost its aura that way and did nothing.

**Later, and power that lasts.** A Later's effects land on whoever played
it `rounds` rounds from now, as if it played them itself then — **aiming at
nothing**. That is the whole rule for what may go inside (`canGoInLater`,
checked by the validator and offered by the editor's `in-later` list):

- **Verbs that happen to a creature on its own tile** (`EFFECT_INFO.tile`:
  damage to itself, block, thorns, heal, power, energy, draw…) go through
  `applyTo`, like a mark under its feet. So do Prolong and Pulse, which
  need nobody (`laterVerb`).
- **Shapes that need no aim:** a summon (stands beside the maker, as a
  summon with no target does), a mark (under the maker), a burst (around
  the maker), a boon, a trail, or another Later. `landOn` plays these
  through `resolveEffect` with a `Play` of the actor alone: target its own
  tile for a mark or burst, otherwise none, and no reach.
- **Never** what aims (damage at a foe, knockback, pull, tame, mend), moves
  (leap, advance) or is about cards being played (echo, command). Allowing
  those needs a rule for what they aim at when they land — re-aim at the
  nearest foe in reach, as enemies do, was the suggestion — and was left
  for later on purpose.

The Broodmother's Lay Eggs is the example: in 2 rounds, two Bugs hatch.

**As a creature falls (`onDeath`).** An enemy's definition may carry
`onDeath`: effects played the moment it dies, from where it fell, aimed at
nothing — the same contents and the same `landOn` as a Later (`dying`), with
amounts worked out from the fallen creature as it falls. A summon stands
beside the body, a burst goes off around it (friends too, unless `affects`
says), a mark goes under it. Verbs that would land on the creature itself
do nothing, and the validator warns; a boon or a trail likewise. It is on
the definition, not a Later with a "death" timing, on purpose: a Later is
something *played*, and a Slime killed before its first turn would never
have played its split. It fires from `dealDamage`, for any side (a tamed
Slime splits for the player, within `maxAllies`), and not when a summon
fades or an ally is released. The validator refuses a fall that summons
something that, sooner or later, summons it again (`fallsInto`): that is
why the Slime splits into Slimelets, which do not split. The enemy tooltip
says what happens AS IT FALLS; the editor's "As it falls" list is an
`in-later` effect list.

- **Amounts and rounds are fixed when played** — every amount in every
  shape, nested ones too (`fixAmounts`) — and stored whole in
  `state.later`, as `LaterEntry`s. "Gain X power; in 2 rounds lose X power"
  takes back exactly the X it gave, however power changed in between, and a
  summon's X health is the X spent when the card was played. A burst's
  Later is fixed from the caster and scheduled on each creature caught.
- **When it lands.** `landLater` runs in `beginTurn` **after** block, energy
  and the hand are refreshed, so a delayed block or energy is not wiped. 0
  rounds lands at once.
- **Who it lands on.** An entry is dropped if its maker has fallen, or was
  left behind on a floor; the player's entries follow him down.
- **Lose power.** Power is permanent, so `losePower` (never below 0) is the
  other half of power that lasts. With `{ "of": "power" }` it's a reset. It
  cues a `gain` with a negative amount, which shows as "−N POWER".
- **Damage from a Later** arrives `via: 'later'`.
- **The HUD** shows the player's power (POW +N), and a chip for each
  pending entry ("IN 2: LOSE 2 POWER"), so a price coming due is never a
  surprise.
- **Card text.** `writeCardText` reads power paired with an equal
  losePower Later as "deal N more damage for R rounds".

**Boons: a stat for a few rounds.** A boon raises one of the player's
stats as if a talisman were held that long: `add` first, then `mul`, like a
talisman's modifier. It is the player's only (an enemy has no stat table;
the validator warns).

- **Amounts and rounds are fixed when played**, as for a Later, and kept in
  `state.boons`. `modifiersOf` includes them beside the talismans, so
  everything that reads `stat()` sees a boon with no code of its own.
- **They count down in `beginTurn`** (`ageBoons`), before the refresh reads
  any stat: "for 2 rounds" is this round and the next. `syncStats` runs as
  one starts and as one ends, so a boon to max health hands the health over.
- **The HUD** shows a yellow chip for each ("2 RND: +2 FIRE DAMAGE"),
  beside the Later chips; the store's signature carries them.
- **Text.** A boon's token is how much it adds (or multiplies by),
  coloured by the stat it raises.

**Trails.** For `rounds` rounds (counting this one, like a boon), every
tile the actor *leaves* gets `mark`, its radius ignored. Either side can
lay one: a lava slug is one card.

- **The hook is in `tick`** where a motion ends: `motion.from` is the tile
  just left, so walking, leaping and being shoved all count. A shove of
  several tiles marks only where it started.
- **Amounts are fixed when played** (`state.trails`), and `ageTrails`
  counts them down in `beginTurn`. The player's go down a floor with him,
  and an ally's with it.
- **It cuts both ways**: walk back over it and it hits you, like any mark.
  The HUD shows the player's as a chip ("3 RND: TRAIL: TAKE 1 DAMAGE").

**Allies, Tame and Mend.** A third faction, `ally`, fights on the player's
side; `sameSide` groups player + allies against enemies. Every non-player
creature plays its deck against `nearestFoe` — enemies pick the nearest of
the player and his allies (so a pet draws attacks), allies the nearest
enemy within `ENGAGE_RADIUS` (8); an ally with nobody to fight advances
toward the player instead (`Play.goal`). Allies act first in the enemy
phase, are hit by auras, block the way, and
drop nothing. They are drawn with a pulsing cyan ring, a green bar and a
cyan-edged intent chip; their tooltip says ALLY. `tame` (amount = the
health threshold) turns the targeted enemy if its health is at most that,
it is not a guardian, and `allies < maxAllies` (a stat, base 2); it gives up
its reward and draws an intent at once. A card that *opens* with Tame only
lights up enemies it can turn (`canTame`). `mend` heals the targeted
creature on the actor's side — an ally, or the enemy the same card just
tamed (`heal` only ever heals the actor). Cards can target `ally`.

**Command.** `command` (the player's, on an ally-targeted card) queues
the targeted ally's telegraphed card to play now, one effect at a time, in
the player's phase: `tick` takes `state.queue` there too, and `holding()`
holds play until it is empty. Entries carry `commanded`, so on its last
effect the ally draws its next card for the enemy phase rather than
standing idle.

**Releasing an ally.** `releaseAlly` sends one away for good, in the
player's own phase: it goes like a faded summon (a `fall` cue with
`faded`), leaves nothing, frees its place, and records `ally_released`.
The HUD lists allies down the right edge (`AllyRail`: portrait, health,
rounds left, how far off). Picking one points the camera at it
(`renderer.lookAt`, which follows it instead of Caden and skips
`clampPan`, until he next moves, it goes, or he recentres) and offers
RELEASE, which asks once more.

**Summon.** Brings an enemy definition (never a guardian) into play on the
summoner's side — an ally for the player, another enemy for an enemy.
`amount` is its health; `rounds`, if given, its lifetime (`ageSummons`; at
0 it fades, leaving nothing). It stands on the target tile if free, else
the nearest free tile to its summoner (`summonSpot`). Limits: the player's
side shares `maxAllies` with tamed creatures; an enemy keeps at most
`MAX_SUMMONS_PER_ENEMY` (2) alive. It draws an intent at once and acts from the next enemy phase. It
drops nothing; `summonedBy`/`expires` on the entity mark it; it stands in a
dashed, turning ring (cyan for the player's side, red for the enemy's — a
tamed ally's ring is solid); its tooltip says SUMMONED with rounds left.

**Area (bursts).** Centred on the target tile (or the caster's own, for a
self/none card; an enemy or ally aims at its foe's tile, within reach), it
hits every living creature within `radius` steps — a diamond, measured the
way range is (`cellsWithin`) — once, at once: **friends too, and the caster
if it is inside**, unless `affects` is `foes` or `friends`. Who is caught is
decided before anything lands. Each gets the listed effects as if it played
them on itself (shared with marked tiles through `applyTo`), but amounts come
from the caster and **damage adds the caster's bonuses** (power, and the
player's damageBonus) — a burst is its own attack, where a mark is not. Only
tile-capable verbs may go inside — and a **Later**, which each creature
caught schedules on itself, its amounts fixed from the caster (so "+2 power,
lose 2 in 2 rounds" gives every ally a power that lasts). **An aura takes an optional `radius`** too,
marking every walkable tile in the diamond, each as its own layer. Aiming:
while an area card is up, the store asks `areaPreview` and the renderer
(`setAim`) shades the covered tiles and puts a blinking red ring under any
of the player's own creatures that would be caught — friendly fire is never
a surprise. Casting cues a `burst` (see **Cues**) before anything lands,
and the renderer flashes it once (`drawBursts`, keyed by the cue's seq,
fading over 650ms).

**Adding a verb** (a simple effect): the `EffectKind` union and
`EFFECT_INFO` in effects.ts (label, help, sides, tile), a case in
`resolveEffect` (and in `applyTile` if it can go on a tile), its wording in
`describeEffect`, `NOW_SHORT`/`NOW_LABELS`, and the phrases in
`utils/contentText.ts`, plus `previewAmounts` if it changes a value later
effects read. The schema, the editor's dropdown and the validator's side
warnings pick it up from `EFFECT_INFO`. Add a test.

**Adding a shape** (like aura or summon): an interface in effects.ts
joined to `Effect`, an `isX` guard, a branch at the top of `resolveEffect`,
a zod schema in the discriminated union, and handling in `previewAmounts`,
`nowText`, `hasScaledAmount`, `describeEffect`, the validator's
`amountsIn`/`offSide`, `contentText`, the editor's `EffectList` (`setKind`
and the row), and `Preview`. The typechecker finds most of these once the
union changes — follow its errors.

## Gems, talismans, rewards

- **Gems** (`game/gems.ts`) socket into a `CardInstance`, not a definition —
  `card.gems`, capped at `GEM_SLOTS`. Playing a card resolves its own
  effects and then each gem's, so one gemmed Strike leaves the other three
  plain. Test asserts exactly that. A gem may also change the card itself
  (`cost`, `damage`, `block` on the gem): `gemmedDef` gives the card at the
  cost its gems make it, never below 0 and never for X, and everything that
  asks what a card in hand costs — `canPlay`, `playCard`, the store's
  `describeCard` — goes through it; `gemMods` multiplies, and `playCard`
  carries the multipliers on the `Play` to every blow, burst, block and
  mark the card makes, rounded down (`scaled`). `liveNumbers` takes them as
  `damageMul`/`blockMul`, so the hand shows what lands. A gem's mark lands on the card's
  target, and does nothing on a card with none — an untargeted mark would
  land under the player (a rule in `playCard`).
- **Talismans** (`game/talismans.ts`) carry `modifiers` (permanent, via the
  stat table) and/or `triggers` (effects at a `TriggerPoint`). `fire(game,
  point)` dispatches them (`enemyDefeated` aims at the tile the enemy fell
  on, so a mark there lands there; the rest have no target); the points are wired into `beginTurn`,
  `endPlayerPhase`, the end of the enemy phase, `playCard` and enemy death.
  Duplicates stack, because they are just more modifiers.
- **Rarities** are `starter`, `normal`, `rare`, `mythic`. `starter` is the
  basic stock you begin with (Strike, Guard); `REWARD_POOL` filters it out
  so no reward can ever offer one. That is done by filtering the pool, not
  by weighting it to zero, so an enemy's reward table cannot ask for one by
  mistake. `MOVEMENT_BY_RARITY` prices a discard by rarity — treat those
  numbers as a balance dial and never pin them in a test.
- **Rewards** (`game/rewards.ts`) are rolled **when an enemy spawns**, not
  when it dies — so its tooltip can say what it carries before you commit,
  and so the whole thing stays a function of the seed.
  `DEFAULT_REWARD_CONFIG` is the frequency dial; any enemy definition may
  override part of it via `reward` (the dragon leans towards talismans and
  offers four cards, the chicken offers two commons). `reward.chance` (0..1,
  default 1) is how likely an enemy is to carry anything at all; spawning
  goes through `rollDrop`, which rolls no dice for it at 1, so seeds replay
  as they did before the chance existed.

A won reward queues in `pendingRewards` and is brought up by `tick` only
when the player phase is idle — never mid-enemy-stride. While
`activeReward` is set (or a shop is open — both go through `holding()`),
`playCard`, `movePlayerTo`, `discardForMovement` and `endPlayerPhase` all
refuse, so the modal is not the only thing holding the board. The flip side:
if the modal fails to render, play looks frozen (see the ShopModal gotcha).

**The reward screen tells the kinds apart at a glance**, because players
mixed up adding a card with removing one: each kind has its own colour —
card green, removal red, talisman yellow, gem cyan (never the gem's own
colour: a Ruby's red is removal's) — on the frame and a banner with an icon
(`reward-*` glyphs) and a large verb ("ADD A CARD", "REMOVE A CARD"). The
chosen card is stamped with what will happen to it, and the confirm button
says it again ("✕ REMOVE STRIKE FOR GOOD", in red).

Claiming: `chooseCardReward` (goes on **top** of the draw pile — `drawOne`
pops from the end), `socketGemReward`, `takeTalismanReward`,
`removeCardReward`.

**Removal** is a fourth reward kind: take one card out of the deck for good,
wherever it sits. It never goes below `MIN_DECK` (5), and records
`card_removed` (tally `cardsRemoved`). Its default weight is 8, against card
60, gem 25 and talisman 15. **A weights table that turns kinds off must
turn removal off too:** overrides merge with the defaults, so the guardians'
`{ talisman: 1 }` would otherwise mostly drop removals. That is why their
content says `removal: 0`.

## Coins and shops

**Why one currency and one kind of shop.** Two other designs were weighed
and rejected on fun:

- **Points per reward kind** (card points, gem points and so on, paying out
  at a target). A bar that fills and pops a reward involves no decision.
  It also smooths away the drop's luck, and undercuts reading what an
  enemy carries to choose which fight is worth it.
- **Shops that each sell one kind.** The fun of a shop is weighing unlike
  things against each other (a removal or a talisman?). A card-only shop
  just asks "which card?", and a random layout would sometimes put the
  wrong one in your path. If route choice is wanted later, tilt a unified
  shop's stock by zone or fork instead.

Item drops stay as they were, alongside coins. Whether to make them rarer,
so more of the choosing happens in the shop, is an open balance question.

`game/shop.ts`. Every enemy carries `coins` (content, optional, 0 if left
out); they go into `state.coins` as it falls — none from a summoned one —
with a `coins` cue ("+N COINS" in yellow as it falls, and a clink) and
`coins` on its `enemy_killed` event. Coins stay with the player down the
floors, like the deck.

**A shop is a prop** of type `shop` (see **Props**), so a floor has as many
as its chunks put there — the committed content puts exactly one, anywhere
walkable, in each floor's last chunk. It is not an obstacle. As its chunk is
first populated, `placeShops` adds it to `state.shops` (where, its stock,
`visited`) and lays an aura layer with `shop: true` under it (never ages
out; how the rules and the tile tip know it), which the renderer leaves
undrawn: the building is what shows. `shopAt(state, cell)` finds one, and
`currentShop` is the one the player stands on, which is the one he trades
in. Spawns skip a shop's tile; the draw is still made. A shop near the end
of a floor can be inside the guardian's waking line now: shopping there
wakes it.

**Stock** (`rollStock`) is three cards, a gem, a talisman and a removal,
rolled from `hashSeed(seed, floor, row, col)` — its own stream, so two
shops on a floor stock different things and nothing else in any seed
moves. Prices are the dial, `SHOP_PRICES`; a removal
costs more for each one bought this run (`removalsBought`).

**Trading.** Stepping onto the shop in the player's own phase opens it
(`state.shopOpen`, from `tick` as the step completes; being shoved onto it
opens nothing). ENTER SHOP on the HUD reopens it while standing there.
While it is open play holds, exactly as for a reward (`holding()` guards
play, moves, discards, ending the phase, and rewards coming up).
`buyShopItem`: a card goes on top of the draw pile, a talisman works at
once, and a gem or a removal queues as a reward that comes up after
`leaveShop`. Each buy records `shop_bought` (tally `coinsSpent`, `bought`).
`ShopModal` shows everything on one screen on purpose: the fun is in
weighing unlike things against each other.

The bot heads for the nearest shop it has not been into while it can
afford something there and buys
the dearest thing by a rough order of worth (`shop` in `sim/bot.ts`). At
the committed prices it earns about 190 coins a run and spends about 120,
mostly on removals.

## Renderer

Works entirely in **design units**; `resize()` is the only function that has
heard of pixels. It bakes the design-to-screen scale into the canvas
transform, so no drawing code knows the screen size.

- `DESIGN_W` x `DESIGN_H` is the area guaranteed visible; the canvas scales
  to *contain* it, clamped to `MIN_SCALE`..`MAX_SCALE`.
- `ZOOM` multiplies that — one dial for how close the camera sits.
- `FOCUS_X`/`FOCUS_Y` (0.5, 0.33) pin the player across the middle and a
  third of the way down, clear of the cards along the bottom.
- `camera.anchorY` is why that lands on the *character* rather than the
  tile he stands on: a sprite is drawn upward from its tile, so aiming at
  the tile leaves him floating high — his head sat at 21% when the focus
  said 33%. It pushes the world down by half his drawn height, in design
  units so it holds at every zoom. **`unproject` subtracts it too** — miss
  that and every click lands on the wrong tile.

Dragging is for looking around and persists while you do. The moment the
player walks — or whenever the camera is still catching up with him —
`recentring` turns on and the pan eases back to zero, and it
keeps easing after he stops so one step recentres as surely as a long walk.
A fresh drag cancels it; double-click still snaps back instantly.

`clampPan` bounds how far a drag can go: Caden always stays on screen, and
above `HAND_CLEARANCE` (0.62) so the cards never hide him either. It bounds
his **figure**, not the tile he stands on — `projectY` gives where his feet
are and he is drawn upward from there, so bounding the point alone let his
head slide off the top. It runs on every pan, every frame and on resize,
because the camera drifts under a standing pan and a resize can invalidate
one that was legal when it was made.

Everything that is not a tile is open water: the renderer fills the canvas
with the current zone's own water colour, sunk darker, so the shallows drawn
on the map read as shallows against the deep. `MapStage`'s CSS background
matches, so nothing flashes before the first frame.

**A floor's backdrop** covers that water, if the floor has one
(`backdrops.ts`, `drawBackdrop`). It is the picture in
`app/assets/backgrounds/` named after the floor — "The Farm" is
`the-farm.jpeg` (or .jpg, .png, .webp), found by `import.meta.glob`, so
adding one is dropping a file in. It is drawn still: in screen space and
before the shake, so it never pans, zooms or shakes with the map. It covers
the screen from the centre, cropping what does not fit, under a
`BACKDROP_DIM` (0.35) ink wash so the tiles stay the brightest thing on
screen. The water shows until it loads, and on a floor without one. A test
fails on a picture no floor's name would find — a typo, or a renamed floor.
Pictures no floor uses wait in `art-assets/backgrounds/` (Pale Shelf, and
Ice Land, which was a copy of Frost Spire's); Cinderdeep has none yet, so
its lava shows through, darkened.

Draw order is a painter's algorithm over diagonals of constant `row + col`,
which is the true far-to-near order in this projection. Characters fold into
the same order by interpolated depth. Health bars and intent chips are drawn
in a **separate pass afterwards**, or whoever stands in front paints over
them.

**Over a creature, only its intent**, just above the health bar. What it
carries is in its tooltip (`EnemyTip`), not on the map, at the user's
request: an intent chip with a reward pill stacked on it covered the enemy
behind. (A one-letter reward badge beside the intent was tried on the way.)

**Known and left as is: clicks pick tiles, not bodies.** `pick` tests tile tops only, never
creatures or chips, so clicking an enemy's body lands on the tile behind
it; you have to click its feet. The user chose to leave it for now. If it
comes back, the agreed order was:

1. Let `pick` try creature bodies first (the overlay already records each
   one's feet and head every frame), frontmost winning.
2. Only if still needed: fade chips while aiming a card, or draw anything
   standing in front of a valid target translucent, with the target's
   outline over it (the "x-ray" approach).

Map rotation was rejected. It touches draw order, picking, the camera,
sprite facing and the art spec, and only moves the occlusion rather than
removing it.

**Seeing past peaks: hold F or S.** Tall stacks (Frostfell's peaks
reach 10 layers) hide whole tiles behind them. Held down, F lays the board
flat — every stack drawn as its surface alone (`shown`) — and S shortens
it — every layer drawn `SHORT_LAYER_H` (4) tall instead of `LAYER_H`
(`layerH`), water's sink squashed with it (`sink`), so heights still read.
The change is eased, not instant: `layerNow` moves toward its target at
`LAYER_EASE` (40 units a second, about a third of a second for the whole
squash) each frame (`easeLayers`), because the jump was jarring.
Picking, tile tops and where creatures stand go through the same two
helpers, so a click lands on what is drawn. Letting go, or the window
losing focus, stands the land back up.

Shortening works without a keyboard too: resting the pointer on the top of
a stack more than `DWELL_HEIGHT` (5) layers tall for `DWELL_SECONDS` (1.4)
shortens the land, and it stays while the pointer looks around there —
clicks and cards included — until it points at a tile `DWELL_REACH` (5) or
more steps from the stack that set it off (`trackDwell`/`endDwell` in the
store, ORed with the S key in `applyShorten`). The user found ending it on
the next click or card awkward; tying it to where the pointer is keeps the
view open where they are already looking. Automatic cutaways (cutting a stack
down when it hides a creature or a lit tile) were built and tried, and
the user did not like them: don't bring them back without asking.

## Sprites

Two sources feed one draw path through `frameFor`: a cell of a real sheet,
or the procedural placeholder. A clip names its row and frame count, and the
renderer reads the cell at (`col` + frame, `row` + `sheetRow`) — the same
rule covers Caden's 8x4 cycle sheet and each enemy's single cell.

**A one-frame clip gets its movement from the renderer** (breath, bounce,
lunge, shudder, fade); **a clip with real frames is left alone**. Adding
frames to an enemy needs no other change — the transform motion bows out by
itself.

Cell size is computed from the image and the declared grid, not written
down: Caden's sheet is 1277 wide, not the 1280 an 8x160 grid implies.

**The enemy sheet grows by rows.** It declares `columns: 3` and
`cellHeight: 300` rather than a row count, and its rows are however many
whole 300px rows the image holds (`sheetRows`). Make
`enemies-grid.png` taller, three enemies a row, and every new cell is
usable — in the game and in the editor's picker, which counts them ("room
for 18") — with no code changed. Caden's sheet keeps a fixed `rows`,
since its layout is its animation.

**The editor draws an enemy as the map does** (`editor/Standing.vue`):
the art cropped and fitted to its footprint, its feet on the middle of
the tile, `offsetY` applied, and the bar and chip above its head. If
`drawEntity` changes how it stands a creature, change that to match.

An animated block is drawn **without trimming** — the artist aligned the
frames against each other and per-frame cropping throws that away. Only the
block's overall extent is measured (compositing every frame into one scratch
cell), to stand the character on its feet and hang the bar above its head.
A single still, having no cycle to register against, *is* cropped.

`offsetY` on a sprite nudges art whose measured extent still does not put
the feet where they belong. Design units, so it holds at every zoom.

## One card, three screens

`components/GameCard.vue` is the card: rarity frame, cost, the movement it
is worth, art, gem sockets, rules text. The hand, the spoils screen and the
gem screen all use it, so a card looks the same wherever it appears — they
drifted apart once already, which is why it exists.

It knows nothing about being *held*. The stagger, the lift, the spread, the
deal animation and the discard offer belong to `HandBar`, which positions
it; `HandBar`'s `.card` rule carries transform, cursor and opacity only, and
nothing about the card's own face.

**One card size, everywhere**: 164 × 211, set only by `--card-w` and
`--card-art-h` in `main.css` (phones get 112 wide, still the same on every
screen). No screen overrides it — the hand, the spoils, the gem grid and
the editor preview all used to set their own, and drifted. The height is
fixed too: the rules text gets a box of five 12px Georgia lines (`height: 78px`,
15px apart, overflow hidden), centred both ways by flex around an inner
`.text-body` — which is what the editor measures, since a centred overflow
spills out of the top too and `scrollHeight` only sees the bottom, and the name one 12px line (about 13 capitals). Content
that does not fit is cut off, so the editor preview **measures the real
card** (scrollWidth/scrollHeight once fonts are ready) and warns; a test
run deals every card onto the spoils screen to check none is cut. The live
"Now" value rides in a band across the bottom of the art (`nowText(...,
'short')`, "18 DMG −18 BLK"), not under the rules text, so big numbers can
never push the text out of its box; the tooltip has the full wording. The
hand's overlap is a minimum: past
`--hand-max` (860px) it tightens, so a big hand never runs into the log or
the buttons.

Its root is a `<button>`, so listeners, `disabled` and `title` fall through
from whichever screen is using it.

It also carries its own hover tooltip — full rules text, target, what it is
worth as movement, and each socketed gem with its effect — so every screen
gets it without asking. Three things make that work: a short dwell so it
does not strobe while sweeping across a hand; `Teleport` to `<body>` with
`position: fixed`, because the gem grid scrolls and would otherwise clip it;
and `pointer-events: none`, so the pointer falls through to whatever card is
underneath and the tooltip always follows the card actually being hovered.
Teleported markup escapes scoped styles, so its rules are `:global`.

## Analytics

The rules record what happened; they never know where it goes.
`game/telemetry.ts` defines `GameEvent`, and `record(state, event)` does two
things at once: pushes the event onto `state.events` (the live outbox) and
folds it into `state.tally` (run totals). When a run ends, `run_ended`
carries the whole tally — per-card played / discarded / collected counts,
kills by enemy, gems, talismans, deck size — as **one** event, which is far
cheaper than an event per play.

The store drains `state.events` in `sync()` (before its early return, so an
event is never held back because the HUD didn't change) and hands each to
`track()` in `utils/analytics.ts`, tagged with `run_id`, `seed`, `turn` and
`at_row`. `run_id` is minted in the store, not the game, because it is not
deterministic — the same seed played twice is two runs.

`plugins/posthog.ts` installs the sink. The key is in `.env`
(`NUXT_PUBLIC_POSTHOG_KEY`, a public client key; `.env.example` shows the
shape). **In dev, events print to the console instead of sending**, so
testing doesn't pollute the real project; `NUXT_PUBLIC_POSTHOG_DEV=1` sends
from dev too. Autocapture, pageviews, session replay and surveys are all off:
only the game's own events go out.

To add an event: a new member of `GameEvent`, a `record()` call where it
happens, and a tally line if it should appear in the run summary. Tests in
`test/telemetry.test.ts` read `state.events` directly — no SDK involved.

Verifying delivery: **PostHog silently drops events from headless Chrome**
(bot user-agent filter). Override the user agent over CDP, and block the
upload URLs with `Network.setBlockedURLs` so a test run doesn't land in the
real project.

## Cues

The screen and the speakers learn what happened from `game/cues.ts`, not
by watching state change. The rules call `cue(state, ...)` at the moment
something happens:

- a hit: what it cost, what block took, whether it was fatal, how it
  arrived (a blow, a tile or a burst) and from where
- a fall, and a gain of block, health or power
- a tame, a summon, a shove (knockback or pull), a mark, a burst
- a card played, a discard, each step
- a portal opening, a guardian waking, a descent, a turn
- coins dropping, a shop opening or closing, and a buy
- a reward coming up and being claimed, and the end of the run

As with telemetry, the rules never know who is listening.

- `state.cues` keeps the last `MAX_CUES`, and `state.cueSeq` numbers them.
  A listener remembers the last seq it handled and reads `cuesSince` each
  frame. Nobody drains the feed, so any number can listen.
- A cue carries cells as well as ids, because by the time it is shown the
  creature may be gone.
- Gains are cued only when something was gained: a heal at full health
  shows nothing. Go through `gainBlock`, `heal` and `gainPower` rather than
  adding to `block`, `hp` or `power` directly, or the gain is never seen.
- Cues are not analytics (that's `record`) and not the log (that's `note`).
- Something new worth seeing or hearing: a member of `Cue`, a `cue()` where
  it happens, and a line in `test/cues.test.ts`.

## Sound

Every sound is synthesised in the browser from a recipe. There are no audio
files, so nothing to license. All of it is in `app/audio/`:

- **`synth.ts`** is a small synthesiser in the style of sfxr. A recipe is a
  few layers (sine, triangle, square, saw or noise), each with:
  - a pitch glide, arpeggio `steps` and vibrato
  - an attack/hold/decay envelope
  - swept low- and high-pass filters, and drive

  `render()` mixes the layers, removes DC, normalises to the recipe's `gain`
  and fades the very edges, so nothing clicks. It is pure maths, and the
  tests render every recipe.
- **`sounds.ts`** holds `SOUNDS`, every sound by name, each with a comment
  saying what it is meant to sound like. `SOUND_FILES` is the seam for
  recorded files, as `SHEET_FILES` is for sprites: a name there plays the
  file instead, and nothing else changes.
- **`player.ts`** is `sfx`, the one Web Audio player.
  - Browsers lock audio until the page is pressed or typed in, so
    `plugins/audio.ts` calls `unlock` on the first press or key; anything
    earlier is dropped.
  - It renders each sound on first use and warms the rest in the background.
  - Each play wanders a little in pitch, and is panned by where on screen it
    happened.
  - It limits repeats of one sound (`MIN_GAP`) and total voices, and runs
    the mix through a compressor.
  - Mute is remembered in localStorage (`cq-sound`). The HUD's
    SOUND ON / MUTED button and the M key toggle it.
  - It is safe to import in Node, where there is no window and no sound.
- **`cues.ts`** has `soundsFor(cue, timing)`, the sound design as a pure
  function. `EXAMPLE_CUES` is one of each cue, for the board and the tests;
  `INTERFACE_SOUNDS` lists the ones the interface plays itself (picking up
  and dealing cards, deny, click).

**`MIN_GAP` is checked in both directions.** Sounds are scheduled ahead,
and can be asked for out of order. The hand's deal hooks fire last card
first, so a guard that only allowed "later than the last one" kept one flick
out of five.

**Blows are timed by the screen, not the rules.** The rules deal damage as
the attacker starts its swing. `render/juice.ts` takes new cues each frame
and delays the impact to contact: `MELEE_CONTACT` (0.09s) after the swing,
or `flightTime` for a ranged blow. A fall lands with the blow that caused it.

**The sound board** is `/sounds`, dev only, and removed from production
like the editor. It:

- plays each sound
- draws its waveform and spectrogram (`components/dev/SoundScope.vue`)
- lists what sets it off
- lets you edit a copy of its recipe as JSON and play the edit

Nothing is saved: copy the edit over the recipe in `sounds.ts`.

**Tests.** `npm test` renders every recipe and checks that it:

- is finite, peaks at its `gain` and is silent at both ends
- is loud enough to hear, and under two seconds long
- rises or falls the way its comment says, judged by zero crossings

Every cue kind must make a sound, and every sound must be used.

**To add a sound:** a recipe in `SOUNDS` with a comment, then a line in
`soundsFor` (or in `INTERFACE_SOUNDS`).

**Verifying sound without hearing it:**

1. Launch Chrome with `--autoplay-policy=no-user-gesture-required`.
2. Press something with `Input.dispatchMouseEvent`; a real press is what
   unlocks sound.
3. Read `window.__game.sfx.history`: the name and scheduled start of each
   sound played.

## Juice

`render/juice.ts` turns cues into how the game looks, as well as how it
sounds.

**The renderer is its `Stage`.** It answers four questions:

- where a cell is on screen (`locate`, `feet`)
- how tall a creature is drawn (`heightOf`): feet to health bar, from the
  last frame's overlay, so the art decides
- a creature's main colour (`colourOf`), sampled from its sprite once per
  kind

**Timing.** Everything a blow sets off waits for contact (`MELEE_CONTACT`)
or for its projectile (`flightTime`). A fall waits for the blow that caused
it (`lands`). The rules have already resolved it; the juice decides when it
is seen.

**What there is:**

- **Numbers.** Damage is red on the player's side, white on enemies, and
  yellow when heavy. Blocked damage reads "N BLOCKED" in blue. Gains read
  "+N", "+N BLOCK", "+N POWER" and "TAMED"; power lost reads "−N POWER" in
  grey. "+N COINS" rises in yellow as an enemy falls (`impactOf` times it by
  the fall just before it). They start just above the health bar, so it is
  never hidden, and stack per tile.
- **A flash.** The sprite's silhouette, in one colour, laid over it. The
  cut-outs are cached per frame and colour, and shrunk to at most 192px.
- **Particles.** Sparks; shards in the creature's colour, lightened (an
  average colour reads dark); rising motes; step dust.
- **Rings** on the ground, for a mark, summon, tame, fall or portal, and
  two red ones for a guardian waking.
- **Projectiles** for ranged blows: cool for the player's side, warm for
  enemies.
- **Washes** over the whole screen: white going down a floor, red on death,
  dark when a guardian wakes.

**Shake** is trauma-based: `trauma` runs 0..1, the offset goes with its
square, and it settles at 1.6 a second. It is one translate over the map;
the washes are drawn outside it.

**Hit-stop.** `timeScale()` is 0 until `freezeUntil`. The renderer passes
`dt × timeScale` to the store's frame, so `tick` holds still while the
screen keeps moving. It is short: up to 0.12s for a hit on Caden, 0.2s for a
guardian falling.

**Less motion.** Under `prefers-reduced-motion` the juice is `calm`: no
shake, fewer particles, and washes capped. The HUD's CSS animations switch
off too.

**The portal** gets `drawPortal` on top of its mark: a beam, two dashed rings
turning opposite ways, and sparks climbing the beam.

**The HUD answers in CSS**, in `index.vue`:

- The HP meter jolts when hurt and glows when healed, 90ms after the value
  changes, which is contact.
- The block badge, the phase tag and the COINS count pop. They are keyed on
  their values, so the animation runs again on each change.
- A banner names each floor on arrival. A guardian waking gets a red one
  in the same place ("THE GUARDIAN WAKES", its name at 48px), keyed on the
  cue's seq, and never over the floor's own.
- A red frame beats round the screen at 30% health or less.
- The ending screen fades in after 0.7s.

`HandBar` sees each card off by how it left (`store.howLeft`): played cards
fly up, discarded ones drop, and a whole discarded hand goes one after
another.

## HUD style

The HUD is **pixel arcade**, to sit with the pixel-art sprites: hard
3px outlines, a one-pixel bevel, an offset block shadow, no blur, no
rounding, no gradients. Every colour and face is a `--px-*` custom property
in `assets/css/main.css`; components use those, never a hex. Shared pieces
live there too: `.panel`, `.px-button` (coloured by `--btn`,
`--btn-dark`, `--btn-light`, with `is-yellow`/`is-green`/`is-quiet`) and
`.px-tag`.

The whole HUD is **Silkscreen, in capitals** (`--px-font`, self-hosted
through `@fontsource`; `body` sets `text-transform: uppercase`, and the
teleported card tooltip sets it again).

**Every font-size is a multiple of 4px** — 8, 12, 16, 20, 24, 48 — because
Silkscreen is drawn on a 4px pixel grid and is only sharp on it. In between (9, 10, 13px...) the pixels smear and 2, 3 and 8 blur together:
that, not the typeface, is what made the first version hard to read. Two
detours were tried and dropped on the way here: Pixelify Sans (its digits
are ambiguous at any size) and DotGothic16 (clear, but the user did not
like it). Card names are 12px — at 16px the wide capitals fit
nine to a line and "Shield Slam" was cut short; the cost digit is 16px.
Rules text on cards is the one exception to Silkscreen: 12px Georgia, a
smooth serif (8px Silkscreen and 10px Georgia were tried on the way).

The canvas chips (intent labels, health bars) are drawn by the
renderer, which reads the same custom properties once at start
(`readPalette`), so the map and the panels over it agree. Restyle by
changing the variables, not the drawing code.

The hand is a flat row with a small alternating stagger, not a fan:
pixel frames do not rotate cleanly. Because each card covers the right
edge of the one before it, anything a card must show while held (cost,
the discard value) sits on its left.

The design was chosen from mockups on a design canvas; the two runners-up
there (Storybook, Tidepool) were never built.

## Store bridge

`app/stores/game.ts` holds the raw `Game` object as a plain closure
variable — **not** reactive. Deep proxies over entities and map chunks would
be a performance trap at 60fps and would make the rules harder to reason
about.

It publishes a `view` snapshot that the HUD binds to, refreshed only when a
cheap signature changes. **That signature must identify the hand's cards,
not count them** — a bug once made a same-size hand swap fail to repaint,
silently skipping the deal animation. Anything a card's live "Now" value
reads (block, health, energy, power, the hand) is in the signature too.

**Never put a `computed` over the game object.** It is not reactive, so a
computed that reads only the game has no dependencies: Vue runs it once and
serves that value for ever. The FOES counter did exactly that — it showed
the run's first count all run, through kills and new floors. Anything the
HUD shows goes into the `view` snapshot, and its signature.

The tooltips (`enemyTip` — enemies and allies — and `tileTip`) are tracked
every frame from the hover cell, but only written when something changed.

**A moment is not state.** Something the HUD should announce once, like a
guardian waking, has no field to snapshot. The store reads it off the cue
feed in `sync` (`listen`, remembering the last seq heard, reset on a new
run) and publishes it as `announce`, which the page's banner watches by
seq. Use the same pattern for any other one-off announcement.

`store.run` counts runs, and the page keys `MapStage` on it: the renderer is
built around one game object, so a new run (NEW RUN, or coming back from
the editor) needs a new one. Without the key the map kept drawing the old
game.

## Gotchas already paid for

- **TypeScript is pinned to 5.x.** `vue-tsc` cannot run against the TS 7
  native port (it removed the `./lib/tsc` entry point). Don't upgrade until
  vue-tsc supports it.
- **Do not use the `.client.vue` suffix.** Nuxt's client-only wrapper breaks
  template refs, which cost an afternoon of a blank canvas. With
  `ssr: false` the suffix buys nothing anyway.
- **A component needs a single root** if the parent passes it a class; a
  fragment root silently drops it.
- **Never drive a hover effect from CSS `:hover` on an element that moves.**
  The hand's cards lift on hover and a Discard button appears underneath;
  with `:hover` on the card, reaching for that button took the pointer off
  the card and it ducked away — jitter. Focus is tracked in JS on the slot
  (`is-focused`), and the slot contains an invisible `.zone` that grows past
  the lifted card, the button and the gap between them, so the pointer never
  falls out. `pointerenter`/`pointerleave` count descendants, which is what
  makes the zone work. Verify changes here by creeping a synthetic pointer
  along the path and sampling the lift; it must not dip.
- **`TransitionGroup` and CSS transforms fight.** The deal animation lives
  on a slot element *wrapping* each card; the stagger transform lives on the
  card. They would clobber each other on one element.
- **`window.__game`** is exposed in dev (`MapStage.vue`) with `store`,
  `renderer`, `game`, `makeEntity`, `entityDef`. Drive it over CDP to verify
  behaviour in a real browser rather than guessing.
- **When patching files with a script, assert your search string matched.**
  Two template edits silently no-op'd because indentation had shifted.
- **Enemy cards and player cards are separate tables.** Enemy cards live
  in `cards/intents.ts` and are looked up with `intentDef`; `cardDef` only
  knows the player's. They used to share ids (`strike`), and the tip once
  told you a Warden would "deal 6 damage to an adjacent enemy". Enemy card
  ids are prefixed with the enemy (`wolf_lunge`) so they cannot collide.
- **The editor reformats files under you.** `cards/definitions.ts` (back
  when it held the cards) was reflowed to double quotes and one property
  per line mid-session, which silently broke single-line search strings.
  Card data is JSON in `content/` now — change it through the editor or by
  parsing and re-serialising, never by string patching. For code, match
  structurally rather than on an exact line, and always assert the
  substitution count.
- **Global class names collide.** GameCard's teleported tooltip styles
  `.tip` globally (`position: fixed`), and the editor styles `.bar` (its
  header) unscoped. A preview panel named `.tip` flew off over the form; a
  health bar named `.bar` vanished. Pick specific names (`foe-tip`,
  `hp-bar`) for anything new.
- **A `watch` in `<script setup>` runs its getter immediately**, during
  setup. One that read a `const` declared further down threw (temporal
  dead zone) and silently took the whole component with it — the editor's
  preview disappeared. Put watchers after everything they read.
- **A new component is invisible to a dev server started before it
  existed.** Auto-import never registered `ShopModal`, so the page rendered
  an empty `<shopmodal>` tag (a "Failed to resolve component" warning) and
  the rules held play for a shop nobody could see. A fresh server — like
  the one a browser check starts — hides this. Import a new component the
  page depends on by hand, or check the console of the user's running
  server (port 3000).
- **The first page load after adding a dependency can fail** with "Failed
  to fetch dynamically imported module": Vite re-optimises deps and
  invalidates the page mid-load. Reload; it is not a code error.
- **zod infers `string` from a cast enum list.** Cast to the real union
  (`KINDS as [EffectKind, ...EffectKind[]]`), not `[string, ...string[]]`,
  or every inferred content type widens and the editor stops typechecking.
- **New fields on `Entity` or `GameState`** must be initialised in
  `makeEntity` / `createGame` — tests and the sandbox build entities there.
- **A `watch` on a getter that builds an array fires on every refresh.**
  `() => [store.run, store.view?.floor]` is a new array each time the view
  changes, and Vue calls back for any new value, so the floor banner was
  re-shown, and its timer reset, for ever. Compare the values inside it.
- **The simulator runs today's code on HEAD's content.** `sim/content.ts`
  reads content with `git show HEAD`, but the code is the working tree. To
  compare a code change against the code before it, `git archive HEAD` into
  a scratch directory, symlink `node_modules` and `.nuxt`, and run the same
  experiment there with `SIM_CONTENT=working` (the files there are HEAD's).
  To find which half of a change moved a number, gate it behind a
  temporary env var, run both, and put the file back.
- **The log only reports what nearby creatures do.** `noteNear` drops lines
  about enemies and allies more than `ENGAGE_RADIUS` from the player; hits
  and falls are always logged. Use it for any new creature line, or distant
  enemies bury the fight in front of the player.

## Simulator

`sim/` plays the game without anyone playing it: a bot plays whole runs
through the real rules, and a recorder turns them into a **fun scorecard**.
`docs/FUN.md` has the research behind each measure, the findings, and what
was changed because of them. `npm run sim` runs every experiment (about ten
minutes); `npm run sim -- sim/final.sim.ts` runs one. Reports land in
`sim/reports/` as markdown and JSON.

- **The bot** (`bot.ts`) is a careful player of middling skill. It chooses
  card plays by trying each sensible one on a copy of the game and scoring
  the result (`value`), and moves by a positional score: walking distance
  to the goal, incoming damage, a chance to hit something, and marks
  underfoot.
  - **Its numbers compare variants.** They are not a human win rate.
  - **Copies share the world's chunks but get their own bounds**
    (`cloneGame`). A trial that stepped on a portal once moved the real map
    down a floor.
  - **Three stalls it once had are worth knowing about:** walking by
    straight-line distance into dead ends at forks; the goal tile missing
    from its own distance field (`reachable` leaves out where it starts);
    and camping on its own healing mark instead of taking the portal.
  - **A stall-breaker** drops caution after 4 turns without progress.
  - **`SIM_LOOKAHEAD=2`** scores its four best first plays by the best
    follow-up this turn too, so a setup card is seen for what it leads to.
    It is read as the bot plays; the default is 1, so older scorecards
    stay comparable. It raises the committed game's real choices from
    about 27% to 38%, and costs about 2.6× the time.
  - **It picks cards for the deck it has** (`sim/synergy.ts`, the default;
    `SIM_PICK=rarity` is the old rarest-first pick). Each card's effects
    say what it gives (an aura type it lays, power, an ally, a shove) and needs; a payoff
    with no setup in the deck is worth less than nothing and is skipped,
    and a setup with payoffs waiting is worth more. It goes for rewards,
    the shop, and a marking gem only onto a card aimed somewhere. It lifted
    the committed game from 45% to 51% of runs won (with lookahead).
  - **The combo study** (`sim/combo*.sim.ts`, and `combo-family-*` for one
    family at a time) sets it for itself, and switches content on per
    variant (`enable`). The COMBOS.md cards are enabled; its gem and
    talismans are not. FUN.md, section 9, has what it found; the fire
    family was most of the cost of turning the cards on.
  - **It throws its leftover hand away** before ending a turn
    (`tidyHand`; `SIM_KEEP=none`, the default). The game keeps unspent
    cards now, but a bot that kept them, even only its rares, lost about 12
    points of win rate hoarding cards it had no use for. Discarding matches
    the old rule, so scorecards stay comparable with earlier ones.
    `SIM_KEEP=rare` or `all` is there to experiment with.
  - **It plays for this turn.** It cannot save a burst of power for a
    turn with several attacks, time a price paid later (Blood Pact), or
    build a combo across turns in a kept hand. So Battle Fury, Frenzy X and
    Blood Pact score badly for it whatever their numbers. Judge cards like
    those, and the kept hand itself, by playing.
  - **It shops** when it can afford something (`shop`, see **Coins and
    shops**), and values standing on a mark whose `enter` gives power.
- **The recorder** (`run.ts`) taps the cue feed as cues are pushed, since the
  feed only keeps the last 64 and an enemy phase can push more. Kills are
  credited to how the killing blow arrived.
- **The scorecard** (`metrics.ts`) has 11 targets across challenge, drama,
  fairness, decisions, pacing, tactics and variety. `score` counts the passes
  and `funDistance` measures how far off the misses are.
- **Content under test** (`content.ts`) is the committed content (`git show
  HEAD`), so a half-done editor experiment does not skew anything; set
  `SIM_CONTENT=working` to use the files on disk. Variants change a copy of
  it (enemy health and damage, density, decks, rewards, new cards and
  enemies), and stat changes go in as a hidden talisman. Everything is still
  validated.
- **Experiments** are `*.sim.ts` files, run in parallel. Each variant gets
  the same seeds (`seeds()`), so differences come from the variant, not the
  dice. 150 runs give about ±8% on a win rate; `final` (the committed
  game's scorecard, the number to beat) uses 300.
- **The collapsing floor, 2026-12-18** (`sim/collapse.sim.ts`, 150 seeds):
  **28% of runs won**, against 51% with `collapseRows` 0; deaths 8% / 35% /
  41% / 16% by floor, 76 of 107 by falling. A grace of 3 turns rather than 1
  hardly changes it (29%). `LASTING_ROWS` is what makes it winnable: when
  the last rows fell too, the bot won 0%, reaching the end mostly near full
  health and losing the ground before it could beat the guardian.
  **A gap to know about:** the last 9 rows never go, but the guardian only
  wakes within `GUARDIAN_WAKE_ROWS` (5) of the end, so on the first three of
  them the player can still stand and cycle his deck beside a sleeping
  guardian.
- **Where balance stood on 2026-10-11** (`final`, 300 seeds): after the
  four new floors, **48% of runs won**, deaths 0% / 8% / 58% / 34% by floor
  (The Farm, The Bog, Frostfell, Cinderdeep), 9 of 11 targets — the same
  two misses, real choices and turns per floor. The early floors are now
  gentle and the last two carry the challenge, the reverse of before.
  Before the rework, on the same seeds: 54%, deaths 51% / 40% / 6% / 2%.
- **Where balance stood on 2026-09-30** (`final`, 300 seeds, no
  lookahead): **49% of runs won**, deaths 44% / 46% / 10% by floor, 9 of 11
  targets (up from 8). That is after zones became chunk lists with
  sub-bosses: four easier guardians on the dark column (Gloomslime,
  Ironshell, Broodmother, Cockatrice — each with a rare-leaning card or gem
  reward, not a talisman, which stays with the guardians at a floor's end)
  standing mid-floor, the marsh and the highlands four chunks long, and the
  Bogmaw (`tree`) in the marsh. Before it, on the same seeds: 52% won,
  deaths 1% / 78% / 21%, 8 of 11. Floor 1 now kills and no floor takes more
  than 60%; turns per floor rose from 18 to 20 (target 8–16) because floors
  are longer.

  How it got to the 52% before that, each measured on the same seeds:
  - Turning on the 24 COMBOS.md cards: down to 19%, mostly the fire family.
  - Stronger gems and a full heal on each floor: back to 49%.
  - The user's card rebalance (Scout out, Mend, Vault, Blood Pact): 56%.
  - Enemies playing their decks in order: 48% alone. Waiting until they
    are approached: 67%, because far-off enemies had been powering up
    every turn before they were met.
  - Densities 6 / 9 / 12, to make up for the waiting: 56%.

  Still off: real choices (24%, target 35%+) and turns per floor. The
  existing enemy decks were written as shuffled multisets and now play in
  the order listed; giving them real patterns is the obvious next lever.
  Second Wind was trimmed after testing it as two extra copies in the deck;
  as an ordinary reward it matters more, so heal 8 / draw 2 is worth trying
  again. FUN.md has sections 1–9 of the history; these last steps are only
  here.

## Verifying UI work

Screenshots and DOM measurement beat eyeballing. Launch headless Chrome with
`--remote-debugging-port`, drive it over CDP, and read real values:
`getBoundingClientRect`, `scrollHeight` vs `clientHeight`, computed styles.
Two apparent bugs turned out to be misreadings — text that "clipped" was
actually occluded by an overlapping neighbour, and "missing" intent chips
were enemies correctly clearing them as they resolved.

Note that `--virtual-time-budget` does **not** advance `requestAnimationFrame`
reliably; use real elapsed time for anything animated.

The quickest way to set up a scene: start `npm run dev` on a spare port,
open `/?seed=90210&try=<kind>:<id>` in headless Chrome, then drive the dev
handle `window.__game` (`store`, `renderer`, `game`, `makeEntity`,
`entityDef`, `rollReward`, `movementRange`):

- play a card: `store.select(uid)`, then `store.commitCell({ row, col })`
- see what it can target: `renderer.highlights` (entries of kind `target`)
- open a tooltip: `store.hover({ row, col })`, then read `.tip` /
  `.tile-tip` from the DOM
- end the turn: `store.endPhase()`, and wait for `game.state.phase` to be
  `player` again
- zoom in on something: `Page.captureScreenshot` with a `clip` and
  `scale: 2`; take two a moment apart to see motion
- walk somewhere: `store.commitCell({ row, col })` with nothing selected,
  which takes the real path, rather than setting `motion` by hand

**Rows outside the current floor are open air** (`World.setBounds`; floor
0 is rows 0–47). A script that hunts along a row for footing must stop at
the map's width, or on a row off the floor it spins for ever and hangs the
page, which looks exactly like a game bug.

**A fresh dev server can hide what the user sees.** The one a check starts
has every component registered; theirs (usually port 3000) may not (see
the ShopModal gotcha). When they report something the check cannot
reproduce, load their server too and read its console.

Anything the editor saves during a browser check lands in `content/` —
undo it before committing.

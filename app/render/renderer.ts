/* The map renderer.

   Imperative and framework-free: it owns a canvas, a requestAnimationFrame
   loop and nothing else. Vue never reaches inside this, and this never
   reaches into Vue — it reads game state once per frame and draws it.

   Draw order is a painter's algorithm over diagonals of constant row + col,
   which is the true far-to-near order in this projection. Characters are
   folded into the same order by their interpolated depth, so someone
   standing behind a tall outcrop is correctly hidden by it. */

import { tick } from "../game/actions";
import { entityDef } from "../game/entities/definitions";
import { type Entity, STATIC_ANIMATIONS } from "../game/entities/types";
import type { PropDefinition } from "../game/map/props";
import { auraType } from "../game/auras";
import type { Cell } from "../game/map/navigation";
import {
  floorRows,
  KIND_OF,
  type FacePalette,
  LAYOUT,
  type TileKind,
  type TileLetter,
  VOID,
  ZONES,
} from "../game/map/tiles";
import { type Game, type AuraLayer, isCracked } from "../game/state";
import {
  type Camera,
  DESIGN_H,
  DESIGN_W,
  FOCUS_X,
  FOCUS_Y,
  HAND_CLEARANCE,
  MAX_SCALE,
  MIN_SCALE,
  ZOOM,
  diamondPath,
  hash,
  HH,
  HW,
  LAYER_EASE,
  LAYER_H,
  SHORT_LAYER_H,
  projectX,
  projectY,
  TILE_H,
  TILE_W,
  unproject,
  type Viewport,
} from "./iso";
import { BACKDROP_DIM, backdropFor } from "./backdrops";
import { Juice, type Stage } from "./juice";
import { drawBadges, drawMark, MAX_BADGES, plainLook } from "./marks";
import { frameFor, type SourceFrame } from "./sprites";

export type HighlightKind = "move" | "target" | "path" | "hover";

interface HighlightStyle {
  fill: string;
  stroke?: string;
  /** Neon needs the glow as much as the line. */
  glow?: number;
}

const HIGHLIGHT: Record<HighlightKind, HighlightStyle> = {
  move: { fill: "rgba(57, 255, 20, 0.1)", stroke: "#39ff14", glow: 9 },
  target: { fill: "rgba(224, 122, 95, 0.3)", stroke: "#ff7a58", glow: 6 },
  path: { fill: "rgba(240, 232, 170, 0.4)" },
  hover: { fill: "rgba(255, 255, 255, 0.18)" },
};

export const cellKey = (row: number, col: number): string => `${row}:${col}`;

export interface RendererHooks {
  /** Called once per frame before drawing, with seconds elapsed. */
  onFrame?: (dt: number) => void;
}

/* The HUD's colours and faces, read from the CSS custom properties in
   main.css so the chips drawn on the canvas match the panels drawn over it.
   Read once, when the renderer starts; the fallbacks are the same values,
   for a canvas made before the stylesheet has landed. */
interface HudPalette {
  ink: string;
  panel: string;
  text: string;
  muted: string;
  red: string;
  yellow: string;
  green: string;
  blue: string;
  cyan: string;
  font: string;
}

function readPalette(): HudPalette {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) =>
    css.getPropertyValue(name).trim() || fallback;
  return {
    ink: read("--px-ink", "#0b0b17"),
    panel: read("--px-panel", "#262b44"),
    text: read("--px-text", "#f4f4f4"),
    muted: read("--px-muted", "#8b9bb4"),
    red: read("--px-red", "#e43b44"),
    yellow: read("--px-yellow", "#feae34"),
    green: read("--px-green", "#63c74d"),
    blue: read("--px-blue", "#0099db"),
    cyan: read("--px-cyan", "#2ce8f5"),
    font: read("--px-font", "'Silkscreen', monospace"),
  };
}

/* Rows falling away as the floor collapses: each tile lets go a moment
   after its neighbours, drops faster and faster, and fades out. */
/** The longest a tile waits before it goes, in seconds. */
const FALL_STAGGER = 0.3;
/** How hard it falls, in design units a second, every second. */
const FALL_PULL = 1500;
/** How long it takes to go out of sight once it has let go. */
const FALL_SECONDS = 0.85;

/** Has the player asked their system for less motion? */
const prefersCalm = (): boolean =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

export class MapRenderer implements Stage {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly game: Game;
  private readonly hooks: RendererHooks;

  private view: Viewport = { width: DESIGN_W, height: DESIGN_H };
  private camera: Camera = {
    row: 0,
    col: 0,
    panX: 0,
    panY: 0,
    focusX: FOCUS_X,
    focusY: FOCUS_Y,
    anchorY: 0,
  };
  /* Set once the player walks: the view slides back onto him, undoing
     whatever the last drag was looking at. */
  private recentring = false;
  /* Someone other than Caden the camera is following for now — an ally
     picked from the HUD's list. Dropped as soon as he moves, or it goes. */
  private looking: string | null = null;
  private scale = 1;
  private raf = 0;
  private last = 0;
  private observer: ResizeObserver | null = null;

  private highlights = new Map<string, HighlightKind>();
  /* The area an area card would cover where it is aimed, and the friends
     it would catch — drawn so friendly fire is seen before it happens. */
  private aim: { cells: Set<string>; friends: Set<string> } | null = null;
  /* When each burst was first drawn, so each flashes once and fades. Keyed
     by the burst cue's seq; the game keeps the recent cues, the renderer
     only reads them. */
  private burstStarts = new Map<number, number>();
  /* Rows on their way down, and when each lot went: taken from the
     collapse cues, and forgotten once the last tile is out of sight. */
  private falls: Array<{ from: number; to: number; start: number }> = [];
  private fallsSeen: number;
  private readonly calm = prefersCalm();
  private hover: Cell | null = null;
  /** The title screen's slow drift down a floor: the camera follows this
   *  point instead of Caden, who is not drawn, and neither are the bars and
   *  chips over the creatures — the land and its enemies alone. Clicks pick
   *  nothing. Null in play. */
  tour: { row: number; col: number; speed: number } | null = null;
  /** Held down (F): every stack drawn one layer high, its surface only —
   *  the board laid flat, to read a position past the peaks. */
  flatten = false;
  /** Held down (S): every layer drawn SHORT_LAYER_H tall instead of
   *  LAYER_H — the land squashed, its heights still showing. */
  shorten = false;
  /* Health and intent belong on top of the scene, not inside it: drawn in
     the depth pass they get painted over by whoever stands in front. */
  private overlay: Array<{
    sx: number;
    top: number;
    feet: number;
    entity: Entity;
  }> = [];
  private readonly palette: HudPalette = readPalette();
  /** Sound and spectacle, from the game's cues. */
  private readonly juice: Juice;
  /** The time of the frame being drawn, in seconds. */
  private clock = 0;
  /** White (and blue, and green) cut-outs of sprite frames, for flashes. */
  private readonly silhouettes = new WeakMap<
    object,
    Map<string, HTMLCanvasElement>
  >();
  /** Each kind of creature's main colour, sampled from its picture. */
  private readonly tints = new Map<string, string>();

  constructor(
    canvas: HTMLCanvasElement,
    game: Game,
    hooks: RendererHooks = {},
  ) {
    this.canvas = canvas;
    this.game = game;
    this.hooks = hooks;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    this.ctx = ctx;
    this.juice = new Juice(game, { palette: this.palette, calm: this.calm });
    this.fallsSeen = game.state.cueSeq;
    for (const item of game.state.cues)
      if (item.type === "burst") this.burstStarts.set(item.seq, -Infinity);

    const self = game.state.entities.find(
      (entity) => entity.id === game.state.playerId,
    )!;
    this.camera.row = self.row;
    this.camera.col = self.col;
    // Half his height, less the nudge that already sits him on the tile.
    const sprite = entityDef(self.defId).sprite;
    this.camera.anchorY = sprite.footprint.height / 2 - (sprite.offsetY ?? 0);

    this.resize();
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(canvas);
    }
  }

  /* ------------------------------ lifecycle ---------------------------- */

  start(): void {
    if (this.raf) return;
    this.last = performance.now();
    const frame = (now: number): void => {
      const dt = Math.min((now - this.last) / 1000, 0.1);
      this.last = now;
      const seconds = now / 1000;
      // A hit-stop holds the fight still for an instant; the screen, its
      // shake and its sparks carry on.
      this.hooks.onFrame?.(dt * this.juice.timeScale(seconds));
      this.juice.take(seconds, this);
      this.juice.update(seconds);
      this.update(dt);
      this.easeLayers(dt);
      this.draw(now);
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.observer?.disconnect();
    this.observer = null;
  }

  /** Size the backing store to the element, then bake the design-to-screen
   *  scale into the transform so every drawing routine stays in design
   *  units and none of them has to know the screen size.
   *
   *  The map is full-bleed now, so its shape follows the window rather than
   *  a fixed ratio. Scaling to contain the design area keeps a tile the
   *  same size relative to the screen and guarantees at least that much map
   *  is visible; a window with room to spare shows more of the world rather
   *  than the same slice enlarged. */
  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);

    const contain =
      Math.min(rect.width / DESIGN_W, rect.height / DESIGN_H) * ZOOM;
    this.scale = Math.min(Math.max(contain, MIN_SCALE), MAX_SCALE);
    this.ctx.setTransform(dpr * this.scale, 0, 0, dpr * this.scale, 0, 0);

    this.view = {
      width: rect.width / this.scale,
      height: rect.height / this.scale,
    };
    if (!this.looking) this.clampPan();
  }

  /* ------------------------------ input -------------------------------- */

  setHighlights(highlights: Map<string, HighlightKind>): void {
    this.highlights = highlights;
  }

  setHover(cell: Cell | null): void {
    this.hover = cell;
  }

  /** What an area card being aimed would cover: its tiles, and the ids of
   *  the player's own creatures it would catch. Null when not aiming one. */
  setAim(aim: { cells: Cell[]; friends: string[] } | null): void {
    this.aim =
      aim && aim.cells.length
        ? {
            cells: new Set(aim.cells.map((cell) => `${cell.row},${cell.col}`)),
            friends: new Set(aim.friends),
          }
        : null;
  }

  pan(dx: number, dy: number): void {
    // A deliberate drag wins until he moves again.
    this.recentring = false;
    this.camera.panX += dx / this.scale;
    this.camera.panY += dy / this.scale;
    // Looking at an ally, the drag looks around it; he need not be on
    // screen. Coming back to him clamps again.
    if (!this.looking) this.clampPan();
  }

  /* Looking around is allowed; losing him is not. The pan is held to
     whatever keeps Caden inside a margin of the canvas — and above the
     cards, since being hidden behind the hand is no more use than being
     off the edge. Re-applied every frame, because the camera drifts and
     the viewport can resize under a pan that was legal when it was made. */
  private clampPan(): void {
    const { state } = this.game;
    const self = state.entities.find((entity) => entity.id === state.playerId);
    if (!self || !this.view.width || !this.view.height) return;

    const pos = visualCell(self);
    // Where he would be drawn with no pan applied.
    const naked: Camera = { ...this.camera, panX: 0, panY: 0 };
    const baseX = projectX(pos.col, pos.row, naked, this.view);
    const baseY =
      projectY(pos.col, pos.row, naked, this.view) - this.surfaceOffset(pos);

    /* Bound his whole figure, not the tile under his feet: `baseY` is where
       he stands, and he is drawn upward from there, so bounding the point
       alone would let his head slide off the top. */
    const sprite = entityDef(self.defId).sprite;
    const halfWide = sprite.footprint.width / 2;
    const tall = sprite.footprint.height;

    const inset = 40;
    const limit = (value: number, min: number, max: number): number =>
      min > max ? (min + max) / 2 : Math.min(Math.max(value, min), max);

    this.camera.panX = limit(
      this.camera.panX,
      inset + halfWide - baseX,
      this.view.width - inset - halfWide - baseX,
    );
    this.camera.panY = limit(
      this.camera.panY,
      inset + tall - baseY,
      this.view.height * HAND_CLEARANCE - baseY,
    );
  }

  recentre(): void {
    this.camera.panX = 0;
    this.camera.panY = 0;
    this.recentring = false;
    this.looking = null;
  }

  /** Follow this creature instead of Caden until he next moves, or null to
   *  come back to him. Any drag is dropped: the view goes to it. */
  lookAt(id: string | null): void {
    this.looking = id;
    this.camera.panX = 0;
    this.camera.panY = 0;
    this.recentring = false;
  }

  /** Whom the camera is following instead of Caden, if anyone. */
  get lookingAt(): string | null {
    return this.looking;
  }

  /** Screen point to a cell, respecting height: a tall stack covers the
   *  ground behind it, so test top faces and keep the nearest hit. */
  pick(clientX: number, clientY: number): Cell | null {
    if (this.tour) return null;
    const rect = this.canvas.getBoundingClientRect();
    const px = (clientX - rect.left) / this.scale;
    const py = (clientY - rect.top) / this.scale;
    const flat = unproject(px, py, this.camera, this.view);

    let best: Cell | null = null;
    const span = 6;
    for (
      let row = Math.round(flat.row) - span;
      row <= Math.round(flat.row) + span;
      row += 1
    ) {
      for (let col = 0; col < this.game.world.width; col += 1) {
        const stack = this.shown(row, col);
        if (stack === VOID) continue;
        const palette = this.paletteFor(
          row,
          stack[stack.length - 1] as TileLetter,
        );
        const sx = projectX(col, row, this.camera, this.view);
        const sy =
          projectY(col, row, this.camera, this.view) -
          (stack.length - 1) * this.layerH -
          this.sink(palette);
        if (Math.abs(px - sx) / HW + Math.abs(py - sy) / HH > 1) continue;
        if (!best || row + col > best.row + best.col) best = { row, col };
      }
    }
    return best;
  }

  /* ------------------------------ camera ------------------------------- */

  private update(dt: number): void {
    const { state } = this.game;
    const self = state.entities.find((entity) => entity.id === state.playerId);
    if (!self) return;

    if (this.tour) {
      // Keep the whole screen on the floor: past its first and last rows
      // there is nothing to draw, so the drift starts a screen's reach in
      // and stops a screen's reach short of the end.
      const { first, last } = floorRows(state.floor);
      const above = Math.ceil((this.view.height * this.camera.focusY) / HH) + 7;
      const below =
        Math.ceil((this.view.height * (1 - this.camera.focusY)) / HH) +
        5 +
        Math.ceil((LAYOUT.maxStack * LAYER_H) / HH);
      const lo = first + above;
      const hi = last - below;
      this.tour.row =
        lo > hi
          ? (first + last) / 2
          : Math.min(hi, Math.max(lo, this.tour.row + this.tour.speed * dt));
      this.camera.row = this.tour.row;
      this.camera.col = this.tour.col;
      return;
    }

    // Looking at someone else until he moves, or it is gone.
    if (this.looking) {
      const other = state.entities.find(
        (entity) => entity.id === this.looking && !entity.dead,
      );
      if (!other || self.motion || self.path.length) this.looking = null;
    }
    const followed = this.looking
      ? state.entities.find((entity) => entity.id === this.looking)
      : undefined;
    if (followed) {
      const target = visualCell(followed);
      // Glide there, but jump if it is far: a long pan across the floor is
      // slow to wait for and tells nothing.
      if (Math.abs(target.row - this.camera.row) > 12) {
        this.camera.row = target.row;
        this.camera.col = target.col;
      }
      const k = 1 - Math.exp(-6 * dt);
      this.camera.row += (target.row - this.camera.row) * k;
      this.camera.col += (target.col - this.camera.col) * k;
      // No clampPan: Caden may be well off screen while it is looked at.
      return;
    }

    const target = visualCell(self);
    // A new floor: jump straight there rather than gliding across the gap,
    // and drop any drag, which was looking at the floor he left.
    if (Math.abs(target.row - this.camera.row) > 12) {
      this.camera.row = target.row;
      this.camera.col = target.col;
      this.camera.panX = 0;
      this.camera.panY = 0;
    }
    // Critically damped enough to feel attached without snapping.
    const k = 1 - Math.exp(-6 * dt);
    this.camera.row += (target.row - this.camera.row) * k;
    this.camera.col += (target.col - this.camera.col) * k;

    /* Dragging is for looking around, and it stays put while you do. The
       moment he walks, the view comes back to him — and keeps easing after
       he stops, so a single step recentres as surely as a long one. */
    /* Recentre when he moves — and whenever the camera is still catching up
       with him. A lagging camera makes clampPan add pan to keep him on
       screen, and without this that pan outlived the lag: after any jump
       that was not a walk, the view stayed shoved to one side. */
    const lagging =
      Math.abs(target.row - this.camera.row) +
        Math.abs(target.col - this.camera.col) >
      0.5;
    if (self.motion || self.path.length || lagging) this.recentring = true;
    this.clampPan();
    if (!this.recentring) return;

    const ease = 1 - Math.exp(-4 * dt);
    this.camera.panX -= this.camera.panX * ease;
    this.camera.panY -= this.camera.panY * ease;

    if (Math.abs(this.camera.panX) < 0.5 && Math.abs(this.camera.panY) < 0.5) {
      this.camera.panX = 0;
      this.camera.panY = 0;
      this.recentring = false;
    }
  }

  /* ------------------------------ drawing ------------------------------ */

  /** Deep water, a few shades under the zone's own shallows. */
  private backdrop(): string {
    const zone = this.game.world.zoneAt(Math.round(this.camera.row));
    return darken(zone.palette.water.top, 0.58);
  }

  /** The floor's painting, if it has one: still behind the map — drawn
   *  before the shake, and in screen space, so it neither pans nor shakes —
   *  covering the screen from the centre, and dimmed so the tiles stay the
   *  brightest thing on it. */
  private drawBackdrop(): void {
    const { ctx, view } = this;
    const zone = ZONES[this.game.state.floor];
    const image = zone && backdropFor(zone.name);
    if (!image) return;
    const cover = Math.max(
      view.width / image.width,
      view.height / image.height,
    );
    const w = image.width * cover;
    const h = image.height * cover;
    ctx.drawImage(image, (view.width - w) / 2, (view.height - h) / 2, w, h);
    if (BACKDROP_DIM > 0) {
      ctx.fillStyle = `rgba(11, 11, 23, ${BACKDROP_DIM})`;
      ctx.fillRect(0, 0, view.width, view.height);
    }
  }

  private paletteFor(row: number, letter: TileLetter): FacePalette {
    const kind: TileKind = KIND_OF[letter] ?? "ground";
    return this.game.world.zoneAt(row).palette[kind];
  }

  private draw(now: number): void {
    const { ctx, view } = this;
    const { world, state } = this.game;
    this.overlay.length = 0;
    this.clock = now / 1000;
    this.takeFalls();

    /* The land is an archipelago: everything that is not a tile is open
       water. Taken from the zone's own water colour and sunk a little
       darker, so the shallows on the map read as shallows against it —
       and shown only until the floor's painting, if it has one, is in. */
    ctx.fillStyle = this.backdrop();
    ctx.fillRect(0, 0, view.width, view.height);
    this.drawBackdrop();

    // Everything on the map shakes together; the washes over the whole
    // screen, drawn last, do not.
    const shake = this.juice.shakeAt(this.clock);
    ctx.save();
    ctx.translate(shake.x, shake.y);

    const reach = Math.ceil(view.width / TILE_W + view.height / TILE_H) + 10;
    const firstRow = Math.floor(this.camera.row) - reach;
    const lastRow = Math.ceil(this.camera.row) + reach;

    // Characters join the same depth order, by where they are right now.
    const cast = state.entities
      // On the title screen, the land and its enemies alone.
      .filter((entity) => !(this.tour && entity.id === state.playerId))
      .map((entity) => ({ entity, pos: visualCell(entity) }))
      .map((item) => ({ ...item, depth: item.pos.row + item.pos.col }))
      .sort((a, b) => a.depth - b.depth);
    let next = 0;

    // Stacks and characters, far to near.
    for (let depth = firstRow; depth <= lastRow + world.width - 1; depth += 1) {
      for (let col = 0; col < world.width; col += 1) {
        const row = depth - col;
        if (row < firstRow || row > lastRow) continue;
        const fall = this.fallOf(row, col);
        const stack = fall
          ? this.asDrawn(world.landAt(row, col))
          : this.shown(row, col);
        if (stack === VOID) continue;

        const sx = projectX(col, row, this.camera, this.view);
        const sy =
          projectY(col, row, this.camera, this.view) + (fall?.drop ?? 0);
        if (sx < -TILE_W || sx > view.width + TILE_W) continue;
        if (
          sy < -TILE_H - LAYOUT.maxStack * LAYER_H ||
          sy > view.height + TILE_H + LAYER_H
        )
          continue;

        if (fall) ctx.globalAlpha = fall.alpha;
        this.drawStack(sx, sy, stack, row, col, now, !!fall);
        ctx.globalAlpha = 1;
      }

      while (next < cast.length && cast[next]!.depth <= depth + 0.0001) {
        this.drawEntity(cast[next]!.entity, cast[next]!.pos);
        next += 1;
      }
    }

    while (next < cast.length) {
      this.drawEntity(cast[next]!.entity, cast[next]!.pos);
      next += 1;
    }

    this.drawBursts(now);
    this.juice.drawWorld(ctx, this.clock, this, HW, HH);

    for (const { sx, top, entity } of this.overlay) {
      if (this.tour) break;
      this.drawHealthBar(sx, top, entity);
      if (entity.faction === "player") continue;
      // What it will do, just above its health bar. What it carries is in
      // its tooltip, not on the map: less over whoever stands behind it.
      if (entity.intent)
        this.drawIntent(
          sx,
          top - 11,
          entity.intent.label,
          entity.faction === "ally",
        );
    }
    // Numbers over everything, even the bars.
    this.juice.drawText(ctx, this.clock, this);
    ctx.restore();

    this.juice.drawScreen(ctx, this.clock, view.width, view.height);
  }

  /** The collapses cued since the last frame, and the ones now over. */
  private takeFalls(): void {
    const { cues, cueSeq } = this.game.state;
    for (const item of cues) {
      if (item.type === "collapse" && item.seq > this.fallsSeen)
        this.falls.push({ from: item.from, to: item.to, start: this.clock });
    }
    this.fallsSeen = cueSeq;
    this.falls = this.falls.filter(
      (fall) => this.clock - fall.start < FALL_STAGGER + FALL_SECONDS,
    );
  }

  /** How far down a tile of a falling row has got, and how faint it is —
   *  or null for a row that is not falling. With less motion asked for, it
   *  fades where it stands. */
  private fallOf(
    row: number,
    col: number,
  ): { drop: number; alpha: number } | null {
    const fall = this.falls.find((item) => row >= item.from && row <= item.to);
    if (!fall) return null;
    const t = Math.max(
      0,
      this.clock - fall.start - hash(row, col, 900) * FALL_STAGGER,
    );
    return {
      drop: this.calm ? 0 : 0.5 * FALL_PULL * t * t,
      alpha: Math.max(0, 1 - (t / FALL_SECONDS) ** 2),
    };
  }

  /* Cracks across a tile that is about to fall: a few jagged lines from
     near its middle out to its edges, the same ones every frame, over a
     tile gone a shade darker. */
  private drawCracks(sx: number, ty: number, row: number, col: number): void {
    const { ctx } = this;
    ctx.save();
    diamondPath(ctx, sx, ty);
    ctx.clip();
    ctx.fillStyle = "rgba(11, 11, 23, 0.14)";
    ctx.fill();

    // In the tile's own axes, -1 to 1 from corner to corner of each side.
    const at = (a: number, b: number): [number, number] => [
      sx + (a - b) * HW * 0.5,
      ty + (a + b) * HH * 0.5,
    ];
    const jitter = (salt: number, by: number) =>
      (hash(row, col, salt) - 0.5) * 2 * by;
    const heart: [number, number] = [jitter(910, 0.3), jitter(911, 0.3)];
    const lines: Array<Array<[number, number]>> = [];
    const branches = 5;
    for (let i = 0; i < branches; i += 1) {
      const angle = (i / branches) * Math.PI * 2 + jitter(920 + i, 0.45);
      const line: Array<[number, number]> = [at(...heart)];
      for (let step = 1; step <= 4; step += 1) {
        const out = step * 0.38;
        const bend = angle + jitter(930 + i * 7 + step, 0.5);
        line.push(
          at(heart[0] + Math.cos(bend) * out, heart[1] + Math.sin(bend) * out),
        );
      }
      lines.push(line);
    }
    const trace = (dy: number) => {
      ctx.beginPath();
      for (const line of lines)
        line.forEach(([x, y], i) =>
          i ? ctx.lineTo(x, y + dy) : ctx.moveTo(x, y + dy),
        );
      ctx.stroke();
    };
    ctx.lineJoin = "miter";
    // A faint lit lip under a dark split, so it reads on light ground and
    // dark: two pixels wide on screen, whatever the map is scaled to.
    const px = 1 / this.scale;
    ctx.lineWidth = 2 * px;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
    trace(px);
    ctx.strokeStyle = "rgba(11, 11, 23, 0.4)";
    trace(0);
    ctx.restore();
  }

  private drawStack(
    sx: number,
    sy: number,
    stack: string,
    row: number,
    col: number,
    now: number,
    falling = false,
  ): void {
    for (let layer = 0; layer < stack.length; layer += 1) {
      const letter = stack[layer] as TileLetter;
      const isTop = layer === stack.length - 1;
      this.drawBlock(
        sx,
        sy - layer * this.layerH,
        this.paletteFor(row, letter),
        letter,
        isTop,
        row,
        col,
        now,
      );
    }

    const ctx = this.ctx;
    const top = this.paletteFor(row, stack[stack.length - 1] as TileLetter);
    const ty = sy - (stack.length - 1) * this.layerH - this.sink(top);

    const highlight = this.highlights.get(cellKey(row, col));
    const hovered =
      this.hover && this.hover.row === row && this.hover.col === col;

    /* In layers, from the ground up: the grid highlights (movement,
       targets, the path) belong to the tile's surface, so they go down
       first; auras — portals among them — sit on top, as things
       standing on the ground; then the area-aim preview; and the hover
       outline last, so the pointer's own feedback is never covered. */

    if (falling || isCracked(this.game.state, row))
      this.drawCracks(sx, ty, row, col);

    if (highlight || hovered) {
      const style = HIGHLIGHT[highlight ?? "hover"];
      diamondPath(ctx, sx, ty);
      ctx.fillStyle = style.fill;
      ctx.fill();

      if (style.stroke) {
        ctx.save();
        ctx.strokeStyle = style.stroke;
        ctx.lineWidth = 2;
        if (style.glow) {
          ctx.shadowColor = style.stroke;
          ctx.shadowBlur = style.glow;
        }
        diamondPath(ctx, sx, ty);
        ctx.stroke();
        ctx.restore();
      }
    }

    // A shop's mark is how the rules know it; the building is what shows.
    const marks = this.game.state.auras[`${row},${col}`]?.filter(
      (mark) => !mark.shop,
    );
    if (marks?.length) this.drawMarks(sx, ty, marks, row, col, now);
    if (marks?.some((mark) => mark.portal))
      this.drawPortal(sx, ty, row, col, now);

    // The area an area card would cover, where it is being aimed.
    if (this.aim?.cells.has(`${row},${col}`)) {
      ctx.save();
      diamondPath(ctx, sx, ty);
      ctx.fillStyle = "rgba(254, 174, 52, 0.28)";
      ctx.fill();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = this.palette.yellow;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    if (hovered) {
      ctx.strokeStyle = "rgba(246, 236, 170, 0.85)";
      ctx.lineWidth = 2;
      diamondPath(ctx, sx, ty);
      ctx.stroke();
    }

    const prop = falling
      ? this.game.world.propOn(row, col)
      : this.game.world.propAt(row, col);
    if (prop) this.drawProp(sx, ty, prop);
  }

  /* A prop standing on its tile, the way a creature stands: the art fitted
     inside its footprint, its foot on the middle of the tile top as drawn
     (so flatten and shorten carry it down with the land), nudged by
     `offsetY`. Drawn straight after its stack, it hides what stands behind
     and is hidden by what stands in front, with nothing else needed. */
  private drawProp(sx: number, ty: number, prop: PropDefinition): void {
    const style = prop.sprite;
    if (style.kind !== "sheet") return;
    const frame = frameFor(style, STATIC_ANIMATIONS, STATIC_ANIMATIONS.idle, 0);
    if (!frame) return;
    const fit = Math.min(
      style.footprint.width / frame.sw,
      style.footprint.height / frame.sh,
    );
    const width = frame.sw * fit;
    const height = frame.sh * fit;
    this.ctx.drawImage(
      frame.image,
      frame.sx,
      frame.sy,
      frame.sw,
      frame.sh,
      sx - width / 2,
      ty + (style.offsetY ?? 0) - height * frame.bottom,
      width,
      height,
    );
  }

  /* A marked tile, each mark drawn from its aura type's look
     (`render/marks.ts`). The newest is drawn in full; any others on the
     same tile stand round it as small badges of their own shapes and
     colours, so several marks never blur into one — and past a handful a
     count says how many. The tooltip lists them all. */
  private drawMarks(
    sx: number,
    ty: number,
    marks: readonly AuraLayer[],
    row: number,
    col: number,
    now: number,
  ): void {
    const ctx = this.ctx;
    const t = now / 1000;
    const at = { x: sx, y: ty, row, col };
    const looks = marks.map(
      (mark) => auraType(mark.type)?.look ?? plainLook(mark.colour),
    );
    drawMark(ctx, looks.at(-1)!, at, t, this.palette.ink);
    drawBadges(ctx, looks.slice(0, -1), at, t, this.palette.ink);

    if (marks.length > MAX_BADGES + 1) {
      const { ink, text, font } = this.palette;
      ctx.font = `8px ${font}`;
      const label = `×${marks.length}`;
      const w = Math.ceil(ctx.measureText(label).width) + 6;
      const y = ty + HH * 0.55;
      ctx.fillStyle = ink;
      ctx.fillRect(Math.round(sx - w / 2), Math.round(y - 6), w, 11);
      ctx.fillStyle = text;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, sx, y);
      ctx.textAlign = "start";
      ctx.textBaseline = "alphabetic";
    }
  }

  /* A portal is more than a mark: a column of light standing on it, two
     rings turning opposite ways at its foot, and sparks climbing the
     column — so the way down reads from across the floor. */
  private drawPortal(
    sx: number,
    ty: number,
    row: number,
    col: number,
    now: number,
  ): void {
    const ctx = this.ctx;
    const t = now / 1000;
    const pulse = 0.75 + 0.25 * Math.sin(t * 3);
    const tall = 120;
    const wide = HW * 0.8;

    ctx.save();
    const beam = ctx.createLinearGradient(0, ty, 0, ty - tall);
    beam.addColorStop(0, `rgba(255, 255, 255, ${0.42 * pulse})`);
    beam.addColorStop(0.6, `rgba(190, 250, 255, ${0.14 * pulse})`);
    beam.addColorStop(1, "rgba(190, 250, 255, 0)");
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(sx - wide / 2, ty);
    ctx.lineTo(sx - wide / 3, ty - tall);
    ctx.lineTo(sx + wide / 3, ty - tall);
    ctx.lineTo(sx + wide / 2, ty);
    ctx.closePath();
    ctx.fill();

    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineDashOffset = -t * 30;
    markCircle(ctx, sx, ty, 0.85);
    ctx.stroke();
    ctx.strokeStyle = this.palette.cyan;
    ctx.lineDashOffset = t * 45;
    markCircle(ctx, sx, ty, 0.6);
    ctx.stroke();
    ctx.setLineDash([]);

    for (let i = 0; i < 10; i += 1) {
      const speed = 0.5 + hash(row, col, i + 500) * 0.5;
      const age = (t * speed + hash(row, col, i + 540)) % 1;
      const x = sx + (hash(row, col, i + 580) - 0.5) * wide * 0.8;
      ctx.globalAlpha = 1 - age;
      ctx.fillStyle = i % 3 ? "#ffffff" : this.palette.cyan;
      ctx.fillRect(Math.round(x) - 2, Math.round(ty - age * tall) - 2, 4, 4);
    }
    ctx.restore();
  }

  /* An area burst as it goes off: every tile it covered flashes in its
     colour and fades, and a ring spreads from the centre. Each burst is
     drawn once, from the moment the renderer first sees it. */
  private drawBursts(now: number): void {
    const DURATION = 650;
    const ctx = this.ctx;
    const bursts = this.game.state.cues.filter((item) => item.type === "burst");
    for (const burst of bursts) {
      if (!this.burstStarts.has(burst.seq))
        this.burstStarts.set(burst.seq, now);
      const age = (now - this.burstStarts.get(burst.seq)!) / DURATION;
      if (age < 0 || age >= 1) continue;
      const fade = 1 - age;
      let cx = 0;
      let cy = 0;
      for (const cell of burst.cells) {
        const top = this.tileTop(cell);
        if (!top) continue;
        cx += top.x;
        cy += top.y;
        ctx.save();
        diamondPath(ctx, top.x, top.y);
        ctx.globalAlpha = 0.65 * fade;
        ctx.fillStyle = burst.colour;
        ctx.fill();
        ctx.restore();
      }
      if (!burst.cells.length) continue;
      cx /= burst.cells.length;
      cy /= burst.cells.length;
      const reach =
        (Math.sqrt(burst.cells.length) * 0.6 + 0.5) * HW * (0.4 + age * 0.9);
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.strokeStyle = burst.colour;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(cx, cy, reach, reach * (HH / HW), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    // Forget bursts the game has already dropped.
    const live = new Set(bursts.map((burst) => burst.seq));
    for (const id of this.burstStarts.keys())
      if (!live.has(id)) this.burstStarts.delete(id);
  }

  /** A stack as drawn this frame: its surface alone while F is held, so
   *  everything stands at ground level. Everything that places a thing on
   *  a tile reads this. */
  private shown(row: number, col: number): string {
    return this.asDrawn(this.game.world.stackAt(row, col));
  }

  private asDrawn(stack: string): string {
    return this.flatten && stack !== VOID ? stack[stack.length - 1]! : stack;
  }

  /** How tall a layer is drawn: squashed while S is held. */
  private get layerH(): number {
    return this.flatten ? LAYER_H : this.layerNow;
  }

  /** How tall a layer is drawn right now: eased toward SHORT_LAYER_H while
   *  the land is shortened, and back up to LAYER_H after, at LAYER_EASE a
   *  second — never jumping between the two. */
  private layerNow = LAYER_H;

  private easeLayers(dt: number): void {
    const target = this.shorten && !this.flatten ? SHORT_LAYER_H : LAYER_H;
    const step = LAYER_EASE * dt;
    this.layerNow =
      target < this.layerNow
        ? Math.max(target, this.layerNow - step)
        : Math.min(target, this.layerNow + step);
  }

  /** How far a surface sinks (water), squashed along with the layers. */
  private sink(palette: FacePalette): number {
    return (palette.elev * this.layerH) / LAYER_H;
  }

  /** Where a tile's top face sits, in design units. */
  private tileTop(cell: Cell): { x: number; y: number } | null {
    const stack = this.shown(cell.row, cell.col);
    if (stack === VOID) return null;
    const palette = this.paletteFor(
      cell.row,
      stack[stack.length - 1] as TileLetter,
    );
    return {
      x: projectX(cell.col, cell.row, this.camera, this.view),
      y:
        projectY(cell.col, cell.row, this.camera, this.view) -
        (stack.length - 1) * this.layerH -
        this.sink(palette),
    };
  }

  /** A circle (an ellipse, seen at this angle) filled with a vertical
   *  stripe per mark. */
  /** One block: two walls, and a top face only when nothing is stacked on
   *  it. A buried block never sinks, so no seam can open above it. */
  private drawBlock(
    sx: number,
    sy: number,
    palette: FacePalette,
    letter: TileLetter,
    isTop: boolean,
    row: number,
    col: number,
    now: number,
  ): void {
    const ctx = this.ctx;
    const ty = sy - (isTop ? this.sink(palette) : 0);
    const base = sy + this.layerH;

    ctx.fillStyle = palette.left;
    ctx.beginPath();
    ctx.moveTo(sx - HW, ty);
    ctx.lineTo(sx, ty + HH);
    ctx.lineTo(sx, base + HH);
    ctx.lineTo(sx - HW, base);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(24, 48, 36, 0.14)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = palette.right;
    ctx.beginPath();
    ctx.moveTo(sx, ty + HH);
    ctx.lineTo(sx + HW, ty);
    ctx.lineTo(sx + HW, base);
    ctx.lineTo(sx, base + HH);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    if (!isTop) return;

    diamondPath(ctx, sx, ty);
    ctx.fillStyle = palette.top;
    ctx.fill();

    ctx.save();
    ctx.clip();
    this.drawTexture(palette.texture, sx, ty, row, col, now);
    ctx.restore();

    ctx.strokeStyle = "rgba(24, 48, 36, 0.18)";
    diamondPath(ctx, sx, ty);
    ctx.stroke();
  }

  private drawTexture(
    texture: FacePalette["texture"],
    sx: number,
    sy: number,
    row: number,
    col: number,
    now: number,
  ): void {
    const ctx = this.ctx;
    switch (texture) {
      case "blades":
        ctx.strokeStyle = "rgba(46, 82, 44, 0.35)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < 6; i += 1) {
          const a = hash(row, col, i) * 2 - 1;
          const b = hash(row, col, i + 40) * 2 - 1;
          const x = sx + (a - b) * HW * 0.42;
          const y = sy + (a + b) * HH * 0.42;
          ctx.moveTo(x, y);
          ctx.lineTo(x + 1, y - 5);
        }
        ctx.stroke();
        break;
      case "speckle":
        ctx.fillStyle = "rgba(104, 66, 38, 0.42)";
        for (let i = 0; i < 10; i += 1) {
          const a = hash(row, col, i) * 2 - 1;
          const b = hash(row, col, i + 70) * 2 - 1;
          ctx.fillRect(
            sx + (a - b) * HW * 0.44,
            sy + (a + b) * HH * 0.44,
            2,
            2,
          );
        }
        break;
      case "ripple":
        ctx.strokeStyle = "rgba(224, 248, 244, 0.3)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < 3; i += 1) {
          const y =
            sy +
            Math.sin(now * 0.0014 + (row + col) * 0.7 + i * 2.1) * HH * 0.28 +
            (i - 1) * 7;
          ctx.moveTo(sx - HW * 0.3, y);
          ctx.lineTo(sx + HW * 0.3, y);
        }
        ctx.stroke();
        break;
      case "grain":
        ctx.strokeStyle = "rgba(30, 34, 36, 0.28)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 0; i < 4; i += 1) {
          const a = hash(row, col, i + 120) * 2 - 1;
          ctx.moveTo(sx + a * HW * 0.4 - 6, sy + a * HH * 0.3);
          ctx.lineTo(sx + a * HW * 0.4 + 6, sy + a * HH * 0.3 + 2);
        }
        ctx.stroke();
        break;
      case "none":
        break;
    }
  }

  /** A sprite standing upright in the middle of its tile, plus the bits the
   *  player has to be able to read: health, and what an enemy intends. */
  private drawEntity(entity: Entity, pos: { row: number; col: number }): void {
    const ctx = this.ctx;
    const def = entityDef(entity.defId);
    const style = def.sprite;
    const clip = def.animations[entity.anim.state];

    // On ground that is going, it goes with it; once that is gone, so is it.
    const fall = this.fallOf(entity.row, entity.col);
    if (!fall && !this.game.world.contains(entity.row)) return;

    const sx = projectX(pos.col, pos.row, this.camera, this.view);
    const sy =
      projectY(pos.col, pos.row, this.camera, this.view) -
      this.surfaceOffset(pos) +
      (fall?.drop ?? 0);

    if (sx < -TILE_W * 2 || sx > this.view.width + TILE_W * 2) return;
    if (sy < -TILE_H * 6 || sy > this.view.height + TILE_H * 4) return;

    // Shadow first, so the character is planted on the tile rather than
    // floating above it — and so an unloaded sheet still shows occupancy.
    ctx.fillStyle = "rgba(16, 30, 24, 0.3)";
    ctx.beginPath();
    ctx.ellipse(sx, sy, HW * 0.34, HH * 0.34, 0, 0, Math.PI * 2);
    ctx.fill();

    // An ally stands in a ring of the player's colour, so which side it is
    // on reads at a glance, before any tooltip. A summoned creature's ring
    // is dashed and slowly turns — in its side's colour, so an enemy's
    // summons read as summoned too.
    // Caught in the area being aimed, on the player's own side: a blinking
    // red warning ring, so friendly fire is never a surprise.
    if (this.aim?.friends.has(entity.id)) {
      ctx.save();
      ctx.strokeStyle = this.palette.red;
      ctx.globalAlpha = 0.55 + 0.45 * Math.sin(performance.now() / 110);
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(sx, sy, HW * 0.5, HH * 0.5, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (entity.faction === "ally" || entity.summonedBy) {
      const t = performance.now();
      ctx.save();
      ctx.strokeStyle =
        entity.faction === "enemy" ? this.palette.red : this.palette.cyan;
      ctx.globalAlpha = 0.75 + 0.2 * Math.sin(t / 300);
      ctx.lineWidth = 2;
      if (entity.summonedBy) {
        ctx.setLineDash([5, 4]);
        ctx.lineDashOffset = -t / 60;
      }
      ctx.beginPath();
      ctx.ellipse(sx, sy, HW * 0.42, HH * 0.42, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const frame = frameFor(style, def.animations, clip, entity.anim.frame);
    if (!frame) return;

    // Fit the artwork inside its footprint, keeping its proportions, and
    // stand it on the tile: the sheet art is centred on the bottom of its
    // cell, so the bottom edge of the measured content is where it rests.
    const move = this.motionOf(entity, clip, pos);

    const fit = Math.min(
      style.footprint.width / frame.sw,
      style.footprint.height / frame.sh,
    );
    const width = frame.sw * fit;
    const height = frame.sh * fit * move.squash;

    const nudge = style.offsetY ?? 0;

    ctx.save();
    ctx.globalAlpha = move.alpha;
    ctx.translate(sx + move.lunge * entity.facing, sy + move.bob + nudge);
    if (move.tilt) ctx.rotate(move.tilt * entity.facing);
    // The artwork already points one way; only flip when it should not.
    if (entity.facing !== style.faces) ctx.scale(-1, 1);
    // `bottom` is where the feet are inside the frame, so this stands the
    // character on the tile however much empty space the sheet leaves.
    ctx.drawImage(
      frame.image,
      frame.sx,
      frame.sy,
      frame.sw,
      frame.sh,
      -width / 2,
      -height * frame.bottom,
      width,
      height,
    );
    // Struck, healed, braced: the whole figure lights up for an instant.
    const flash = this.juice.flashOf(entity.id, this.clock);
    const cutout = flash && this.silhouette(frame, flash.colour);
    if (flash && cutout) {
      ctx.globalAlpha = move.alpha * flash.strength;
      ctx.drawImage(
        cutout,
        0,
        0,
        cutout.width,
        cutout.height,
        -width / 2,
        -height * frame.bottom,
        width,
        height,
      );
    }
    ctx.restore();

    if (entity.dead) return;
    // Likewise the bar sits above the artwork, not above the empty frame,
    // and follows the same nudge so it stays a fixed gap off the head.
    const crown = sy + nudge + height * (frame.top - frame.bottom);
    this.overlay.push({ sx, top: crown - 10, feet: sy, entity });
  }

  /* A clip with one frame is a still picture, so the life has to come from
     moving it: a breath at rest, a bounce while walking, a lunge into an
     attack, a shudder when hit. A clip with real frames animates itself and
     is left alone — which is why this faded out for Caden the moment his
     cycles arrived, and still carries the enemies. */
  private motionOf(
    entity: Entity,
    clip: { frames: number; fps: number },
    pos: { row: number; col: number },
  ): {
    bob: number;
    lunge: number;
    tilt: number;
    alpha: number;
    squash: number;
  } {
    const still = { bob: 0, lunge: 0, tilt: 0, alpha: 1, squash: 1 };
    if (clip.frames > 1) return still;

    const now = performance.now() / 1000;
    // Offset by position so a crowd does not breathe in unison.
    const offset = pos.row * 0.7 + pos.col * 1.3;
    const progress = entity.anim.done
      ? 1
      : Math.min(1, entity.anim.elapsed * clip.fps);

    switch (entity.anim.state) {
      case "idle":
        return { ...still, bob: Math.sin(now * 2.2 + offset) * 1.6 };
      case "walk":
        return {
          ...still,
          bob: -Math.abs(Math.sin(now * 9 + offset)) * 4,
          tilt: Math.sin(now * 9 + offset) * 0.05,
        };
      case "attack":
      case "ranged":
        return {
          ...still,
          lunge: Math.sin(progress * Math.PI) * 12,
          bob: -Math.sin(progress * Math.PI) * 4,
        };
      case "hurt":
        return {
          ...still,
          lunge: -Math.sin(progress * Math.PI * 3) * 6,
          alpha: 0.5 + 0.5 * Math.abs(Math.cos(progress * Math.PI * 3)),
        };
      case "die":
        return {
          bob: progress * 6,
          lunge: 0,
          tilt: progress * 0.6,
          alpha: 1 - progress * 0.9,
          squash: 1 - progress * 0.25,
        };
      default:
        return still;
    }
  }

  /** How far above the base of a cell its walking surface sits, including
   *  the part-way height of a character stepping between two levels. */
  private surfaceOffset(pos: { row: number; col: number }): number {
    // The land as generated: someone falling with it is still standing on it.
    const heightAt = (row: number, col: number) =>
      this.game.world.landAt(row, col).length;
    const a = { row: Math.floor(pos.row), col: Math.floor(pos.col) };
    const b = { row: Math.ceil(pos.row), col: Math.ceil(pos.col) };
    // As drawn: laid flat, every surface is the ground's.
    const ha = this.flatten ? 1 : heightAt(a.row, a.col);
    const hb = this.flatten ? 1 : heightAt(b.row, b.col);
    const mix = Math.max(pos.row - a.row, pos.col - a.col);
    const height = ha + (hb - ha) * mix;
    return Math.max(0, height - 1) * this.layerH;
  }

  /* Chips are pixel-style like the HUD: a black outline, a flat fill, no
     rounding. Everything is snapped to whole design units so the outline
     stays one crisp line. */
  private drawHealthBar(sx: number, sy: number, entity: Entity): void {
    const ctx = this.ctx;
    const { ink, green, red, blue } = this.palette;
    const w = 34;
    const h = 4;
    const x = Math.round(sx - w / 2);
    const y = Math.round(sy);
    const tall = entity.block > 0 ? h + 2 : h;
    ctx.fillStyle = ink;
    ctx.fillRect(x - 1, y - 1, w + 2, tall + 2);
    // The player's side is green, the enemy red.
    ctx.fillStyle = entity.faction === "enemy" ? red : green;
    ctx.fillRect(
      x,
      y,
      Math.round(w * Math.max(0, entity.hp / entity.maxHp)),
      h,
    );
    if (entity.block > 0) {
      ctx.fillStyle = blue;
      ctx.fillRect(
        x,
        y + h,
        Math.round(w * Math.min(1, entity.block / entity.maxHp)),
        2,
      );
    }
    // Thorns: a row of little spikes along the top of the bar, so a
    // creature that strikes back is seen before it is hit.
    if (entity.thorns > 0) {
      ctx.fillStyle = ink;
      for (let i = 0; i < 5; i += 1) {
        const px = x + 3 + i * 7;
        ctx.fillRect(px, y - 4, 3, 3);
        ctx.fillRect(px + 1, y - 6, 1, 2);
      }
      ctx.fillStyle = red;
      for (let i = 0; i < 5; i += 1) {
        const px = x + 3 + i * 7;
        ctx.fillRect(px + 1, y - 3, 1, 2);
      }
    }
  }

  /* ------------------------------ for the juice ----------------------- */

  /* The renderer is the juice's Stage: where things are on screen right
     now, in design units, and how the creatures look. */

  get width(): number {
    return this.view.width;
  }

  get height(): number {
    return this.view.height;
  }

  locate(cell: Cell): { x: number; y: number } | null {
    return this.tileTop(cell);
  }

  feet(cell: Cell): { x: number; y: number } {
    return {
      x: projectX(cell.col, cell.row, this.camera, this.view),
      y:
        projectY(cell.col, cell.row, this.camera, this.view) -
        this.surfaceOffset(cell),
    };
  }

  /** From its feet to its health bar, as last drawn — the art decides how
   *  tall a creature really is, not its footprint. */
  heightOf(entityId: string): number {
    const drawn = this.overlay.find((item) => item.entity.id === entityId);
    if (drawn) return drawn.feet - drawn.top;
    const entity = this.game.state.entities.find(
      (item) => item.id === entityId,
    );
    return entity ? entityDef(entity.defId).sprite.footprint.height * 0.85 : 70;
  }

  /* The colour its shards should be: the average of the solid pixels of
     its picture, sampled small, once per kind of creature. */
  colourOf(entityId: string): string | null {
    const entity = this.game.state.entities.find(
      (item) => item.id === entityId,
    );
    if (!entity) return null;
    const known = this.tints.get(entity.defId);
    if (known) return known;
    const def = entityDef(entity.defId);
    const frame = frameFor(def.sprite, def.animations, def.animations.idle, 0);
    if (!frame) return null;
    const size = 16;
    const probe = document.createElement("canvas");
    probe.width = size;
    probe.height = size;
    const c = probe.getContext("2d", { willReadFrequently: true });
    if (!c) return null;
    c.drawImage(
      frame.image,
      frame.sx,
      frame.sy,
      frame.sw,
      frame.sh,
      0,
      0,
      size,
      size,
    );
    let data: Uint8ClampedArray;
    try {
      data = c.getImageData(0, 0, size, size).data;
    } catch {
      return null;
    }
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! < 160) continue;
      r += data[i]!;
      g += data[i + 1]!;
      b += data[i + 2]!;
      n += 1;
    }
    if (!n) return null;
    const tint = `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
    this.tints.set(entity.defId, tint);
    return tint;
  }

  /** A frame cut out in one flat colour, to lay over the sprite as a flash.
   *  Kept small: a flash is gone in a tenth of a second. */
  private silhouette(
    frame: SourceFrame,
    colour: string,
  ): HTMLCanvasElement | null {
    let cutouts = this.silhouettes.get(frame.image as object);
    if (!cutouts) {
      cutouts = new Map();
      this.silhouettes.set(frame.image as object, cutouts);
    }
    const key = `${colour}|${frame.sx},${frame.sy},${frame.sw},${frame.sh}`;
    const known = cutouts.get(key);
    if (known) return known;
    const shrink = Math.min(1, 192 / Math.max(frame.sw, frame.sh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(frame.sw * shrink));
    canvas.height = Math.max(1, Math.round(frame.sh * shrink));
    const c = canvas.getContext("2d");
    if (!c) return null;
    c.drawImage(
      frame.image,
      frame.sx,
      frame.sy,
      frame.sw,
      frame.sh,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    c.globalCompositeOperation = "source-in";
    c.fillStyle = colour;
    c.fillRect(0, 0, canvas.width, canvas.height);
    cutouts.set(key, canvas);
    return canvas;
  }

  /** Screen position of the middle of a tile's top face, in client
   *  coordinates — where the HUD anchors a marked tile's tip. */
  tileTopOf(cell: Cell): { x: number; y: number } | null {
    const stack = this.shown(cell.row, cell.col);
    if (stack === VOID) return null;
    const palette = this.paletteFor(
      cell.row,
      stack[stack.length - 1] as TileLetter,
    );
    const sx = projectX(cell.col, cell.row, this.camera, this.view);
    const sy =
      projectY(cell.col, cell.row, this.camera, this.view) -
      (stack.length - 1) * this.layerH -
      this.sink(palette);
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.left + sx * this.scale,
      y: rect.top + (sy - HH) * this.scale,
    };
  }

  /** Screen position of the point a character's health bar hangs from, in
   *  client coordinates — where the HUD anchors its hover tip. */
  crownOf(entityId: string): { x: number; y: number } | null {
    const entry = this.overlay.find((item) => item.entity.id === entityId);
    if (!entry) return null;
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.left + entry.sx * this.scale,
      y: rect.top + entry.top * this.scale,
    };
  }

  private drawIntent(
    sx: number,
    sy: number,
    label: string,
    ally = false,
  ): void {
    const ctx = this.ctx;
    const { panel, text, font } = this.palette;
    // An ally's chip is edged in the player's colour instead of black.
    const ink = ally ? this.palette.cyan : this.palette.ink;
    ctx.font = `8px ${font}`;
    const upper = label.toUpperCase();
    const width = Math.ceil(ctx.measureText(upper).width) + 10;
    const x = Math.round(sx - width / 2);
    const y = Math.round(sy - 10);

    ctx.fillStyle = ink;
    ctx.fillRect(x - 1, y - 1, width + 2, 16);
    ctx.fillStyle = panel;
    ctx.fillRect(x, y, width, 14);
    ctx.fillStyle = text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(upper, x + width / 2, y + 7);
    ctx.textAlign = "start";
    ctx.textBaseline = "alphabetic";
  }
}

/** Where a character is right now — between two cells while it walks. */
/** A circle lying flat on the ground, which the projection turns into an
 *  ellipse half as tall as it is wide — the tile's own proportions. At
 *  scale 1 it passes through the tile's corners; 0.7 sits inside it. */
function markCircle(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  scale: number,
): void {
  ctx.beginPath();
  ctx.ellipse(sx, sy, HW * scale, HH * scale, 0, 0, Math.PI * 2);
}

/** Scale a #rrggbb colour towards black. */
function darken(hex: string, factor: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) =>
    Math.max(0, Math.min(255, Math.round(((value >> shift) & 0xff) * factor)));
  return `rgb(${channel(16)}, ${channel(8)}, ${channel(0)})`;
}

export function visualCell(entity: Entity): { row: number; col: number } {
  if (!entity.motion) return { row: entity.row, col: entity.col };
  const { from, to, t } = entity.motion;
  const clamped = Math.min(1, Math.max(0, t));
  return {
    row: from.row + (to.row - from.row) * clamped,
    col: from.col + (to.col - from.col) * clamped,
  };
}

/** Re-exported so the store can drive the simulation from the render loop. */
export { tick };

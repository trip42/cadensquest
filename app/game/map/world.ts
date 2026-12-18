/* The world: an endless map streamed as chunks.

   Everything that reads terrain goes through `stackAt`, exactly as the
   prototype did — which is why swapping a hand-authored literal for a
   generator touched one function and nothing else. Chunks are memoised on
   demand and can be pruned behind the player; because `generateChunk` is
   pure, a pruned chunk regenerates identically if it is ever needed again. */

import { CHUNK_ROWS, MAP_WIDTH, type Chunk, generateChunk } from './generate';
import { type PropDefinition, PROPS } from './props';
import { isWalkable, LAYOUT, type Stack, stackHeight, VOID, type Zone, zoneForRow } from './tiles';

export const chunkIndexForRow = (row: number): number => Math.floor(row / CHUNK_ROWS);

export class World {
  readonly seed: number;
  readonly width = MAP_WIDTH;
  private readonly chunks = new Map<number, Chunk>();
  /* The rows that exist. The whole map by default; a run narrows it to the
     floor the player is on, so that floor is all there is — the map ends
     at its edges, and the floors above and below are open air. It narrows
     again as the floor collapses behind him. */
  private first = 0;
  private last = LAYOUT.lastRow;

  constructor(seed: number) {
    this.seed = seed >>> 0;
  }

  /** Make only these rows exist — the floor being played. */
  setBounds(first: number, last: number): void {
    this.first = Math.max(0, first);
    this.last = Math.min(LAYOUT.lastRow, last);
  }

  chunk(index: number): Chunk {
    let chunk = this.chunks.get(index);
    if (!chunk) {
      chunk = generateChunk(this.seed, index);
      this.chunks.set(index, chunk);
    }
    return chunk;
  }

  /** Is this row part of the map at all? The map has two ends: the whole
   *  run's (row 0 and LAST_ROW), or the current floor's once bounded. */
  contains(row: number): boolean {
    return row >= this.first && row <= this.last;
  }

  stackAt(row: number, col: number): Stack {
    if (col < 0 || col >= MAP_WIDTH) return VOID;
    /* Without this the renderer's look-behind — it draws rows well before
       the camera — would generate chunk -1 and on down, and the player
       could walk off the start of the map into terrain that should not
       exist. Open air beyond the ends instead. */
    if (!this.contains(row)) return VOID;
    return this.landAt(row, col);
  }

  /** The land as it was generated, whether or not it is still there: rows
   *  that have fallen, for drawing them as they go. Rows of the map only. */
  landAt(row: number, col: number): Stack {
    if (col < 0 || col >= MAP_WIDTH || row < 0 || row > LAYOUT.lastRow) return VOID;
    const index = chunkIndexForRow(row);
    const local = row - index * CHUNK_ROWS;
    return this.chunk(index).rows[local]?.[col] ?? VOID;
  }

  /** Height of the surface in layers; 0 where there is no tile. */
  heightAt(row: number, col: number): number {
    return stackHeight(this.stackAt(row, col));
  }

  /** What stands here: a tree, a shop, or nothing. */
  propAt(row: number, col: number): PropDefinition | null {
    return this.contains(row) ? this.propOn(row, col) : null;
  }

  /** What was generated here, whether or not the row is still there. */
  propOn(row: number, col: number): PropDefinition | null {
    if (col < 0 || col >= MAP_WIDTH || row < 0 || row > LAYOUT.lastRow) return null;
    const index = chunkIndexForRow(row);
    const id = this.chunk(index).props[row - index * CHUNK_ROWS]?.[col];
    return (id && PROPS[id]) || null;
  }

  /** Ground or trail with no obstacle on it. Everything that moves, paths,
   *  spawns or marks asks this, so an obstacle needs no rule of its own. */
  walkable(row: number, col: number): boolean {
    return isWalkable(this.stackAt(row, col)) && this.propAt(row, col)?.type !== 'obstacle';
  }

  zoneAt(row: number): Zone {
    return zoneForRow(row);
  }

  /** Forget chunks far from the player. Cheap to undo: they regenerate. */
  prune(centerRow: number, keepChunks = 4): void {
    const center = chunkIndexForRow(centerRow);
    for (const index of this.chunks.keys()) {
      if (Math.abs(index - center) > keepChunks) this.chunks.delete(index);
    }
  }

  get chunkCount(): number {
    return this.chunks.size;
  }
}

/* Every test runs against the real content files, installed the same way
   the game installs them. A content file that fails validation fails the
   whole suite here, with the problems listed. */

import { readFileSync } from 'node:fs';
import { CONTENT_FILES, loadContent } from '~/game/content';
import type { Game } from '~/game/state';

export function readContentFiles(): Record<string, unknown> {
  return Object.fromEntries(
    CONTENT_FILES.map((file) => [
      file,
      JSON.parse(readFileSync(new URL(`../content/${file}.json`, import.meta.url), 'utf8')),
    ]),
  );
}

/** Stop the floor collapsing, and mend what is cracked: for a test whose
 *  player stands still for turns on end. */
export function holdGround(game: Game): void {
  game.state.boons.push({ id: 'held', stat: 'collapseRows', mul: 0, rounds: Infinity });
  game.state.ground.cracked = 0;
}

loadContent(readContentFiles());

import { readdirSync, statSync } from "node:fs";

/**
 * Whether `candidate` is a footprint of an install: a file, or a folder with
 * at least one entry. An empty folder doesn't count, since config folders are
 * often created (by Nexus's `on`, or by other tools) before anything is
 * installed.
 *
 * @param {string} candidate
 */
export function hasFootprint(candidate) {
  try {
    const stats = statSync(candidate);
    if (stats.isFile()) return true;
    return stats.isDirectory() && readdirSync(candidate).length > 0;
  } catch {
    return false;
  }
}

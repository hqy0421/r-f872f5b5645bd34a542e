import { rasterPixels } from "../intake/raster.js";

const HEX_DIGITS = "0123456789abcdef";

/**
 * Exact identity key for a decoded color sheet.
 *
 * A color sheet is the same physical object when the pixels it displays are
 * identical: same extent and the same RGBA value at every position. The
 * palette order, the color indices used by the run rows, the payload name and
 * the registration id are encoding/booking details and must not influence the
 * key. A single differing pixel therefore produces a different key.
 */
export function rasterSignature(check) {
  const inspection = check?.content ?? check;
  if (!inspection || !Number.isInteger(inspection.width) || !Number.isInteger(inspection.height)) {
    return null;
  }
  const pixels = rasterPixels(inspection);
  const hex = new Array(pixels.length);
  for (let index = 0; index < pixels.length; index += 1) {
    const value = pixels[index] & 255;
    hex[index] = HEX_DIGITS[value >> 4] + HEX_DIGITS[value & 15];
  }
  return inspection.width + "x" + inspection.height + ":" + hex.join("");
}

/**
 * Group every cleared raster entry of a catalog by its displayed pixels.
 * Entries that failed inspection have no decoded content and are already
 * isolated, so they never join a physical-object group.
 *
 * Returns:
 * - groups: [{ signature, positions: number[], ids: (string|null)[] }]
 * - bySignature: Map<signature, group>
 * - groupByPosition: Map<entry position, group>
 */
export function imageIdentityIndex(catalog) {
  const groups = [];
  const bySignature = new Map();
  const groupByPosition = new Map();
  for (const check of catalog.inspections) {
    if (check.kind !== "image" || !check.content) {
      continue;
    }
    const signature = rasterSignature(check);
    let group = bySignature.get(signature);
    if (!group) {
      group = { signature, positions: [], ids: [] };
      bySignature.set(signature, group);
      groups.push(group);
    }
    group.positions.push(check.position);
    group.ids.push(check.id);
    groupByPosition.set(check.position, group);
  }
  return { groups, bySignature, groupByPosition };
}

function checkFor(catalog, reference) {
  if (typeof reference === "number") {
    return catalog.inspections[reference] ?? null;
  }
  const found = catalog.locate(reference);
  return found.code ? null : found.check;
}

/**
 * Whether two registrations depict the same physical color sheet. Accepts an
 * entry id or an intake position for either side.
 */
export function samePhysicalSheet(catalog, left, right) {
  const leftCheck = checkFor(catalog, left);
  const rightCheck = checkFor(catalog, right);
  if (!leftCheck?.content || !rightCheck?.content) {
    return false;
  }
  return rasterSignature(leftCheck) === rasterSignature(rightCheck);
}

/**
 * All registrations of the same physical sheet as the given entry, including
 * the entry itself. Returns null when the entry is not a cleared raster.
 */
export function physicalSheetGroup(catalog, idOrPosition) {
  const check = checkFor(catalog, idOrPosition);
  if (!check?.content) {
    return null;
  }
  const index = imageIdentityIndex(catalog);
  return index.groupByPosition.get(check.position) ?? null;
}

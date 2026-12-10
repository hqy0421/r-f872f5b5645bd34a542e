import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Catalog } from "../topology/catalog.js";
import { ReceivingDesk } from "../workbench/desk.js";
import { receiveRelease } from "../distribution/receipt.js";
import { rasterPixels } from "../intake/raster.js";
import {
  imageIdentityIndex,
  rasterSignature,
  samePhysicalSheet
} from "../review/identity.js";
import { HoldRegister, resolveHoldClaims } from "../review/holds.js";

const example = readFileSync(new URL("../samples/lakeside.json", import.meta.url), "utf8");

/**
 * Extends the frozen Lakeside sample with the duty-desk scenario:
 *  - tile-mirror: the same picture as "tile" with the palette order permuted
 *    and the run indices remapped so decoded pixels are identical;
 *  - tile-copy: another registration that names the very same payload;
 *  - tile-near: a 4x3 tile identical except for one displayed pixel;
 *  - three new front doors reaching those registrations.
 */
function buildFixture() {
  const doc = JSON.parse(example);
  doc.name = "Lakeside duplicate-sheet desk";
  doc.payloads.push(
    {
      name: "tile-mirror-pixels",
      encoding: "raster",
      value: {
        width: 4,
        height: 3,
        // Original palette was [dark green, gold, sage]. Here the order is
        // [gold, dark green, sage]; every run index is remapped accordingly.
        palette: ["#e4c875", "#214c43", "#92ab9a"],
        rows: [
          [[1, 2], [0, 2]],
          [[1, 1], [2, 2], [0, 1]],
          [[2, 4]]
        ]
      }
    },
    {
      name: "tile-near-pixels",
      encoding: "raster",
      value: {
        width: 4,
        height: 3,
        palette: ["#214c43", "#e4c875", "#92ab9a"],
        rows: [
          // Only pixel (0, 0) changes from palette 0 (dark green) to 2 (sage).
          [[2, 1], [0, 1], [1, 2]],
          [[0, 1], [2, 2], [1, 1]],
          [[2, 4]]
        ]
      }
    }
  );
  doc.entries.push(
    {
      id: "tile-mirror",
      title: "Re-registered color sheet (reordered palette)",
      kind: "image",
      payload: "tile-mirror-pixels",
      bytes: 48
    },
    {
      id: "tile-near",
      title: "Color sheet one pixel off",
      kind: "image",
      payload: "tile-near-pixels",
      bytes: 48
    },
    {
      id: "tile-copy",
      title: "Second number for the same tile payload",
      kind: "image",
      payload: "tile-pixels",
      bytes: 48
    },
    { id: "mirror-sequence", title: "Mirror register", kind: "index", items: ["tile-mirror"] },
    { id: "near-sequence", title: "Near sheet register", kind: "index", items: ["tile-near"] },
    { id: "copy-sequence", title: "Copy register", kind: "index", items: ["tile-copy"] }
  );
  doc.roots.push(
    { id: "mirror", title: "Mirror output door", entry: "mirror-sequence" },
    { id: "near", title: "Near output door", entry: "near-sequence" },
    { id: "copy", title: "Copy output door", entry: "copy-sequence" }
  );
  return doc;
}

const fixtureText = () => JSON.stringify(buildFixture());
const openDesk = () => {
  const desk = new ReceivingDesk(() => new Date("2026-12-10T08:00:00.000Z"));
  desk.open(fixtureText());
  return desk;
};

function pixelDifference(leftCheck, rightCheck) {
  const left = rasterPixels(leftCheck.content);
  const right = rasterPixels(rightCheck.content);
  let byteDiffs = 0;
  let pixelDiffs = 0;
  for (let pixel = 0; pixel < left.length / 4; pixel += 1) {
    let changed = false;
    for (let channel = 0; channel < 4; channel += 1) {
      const offset = pixel * 4 + channel;
      if (left[offset] !== right[offset]) {
        byteDiffs += 1;
        changed = true;
      }
    }
    if (changed) {
      pixelDiffs += 1;
    }
  }
  return { byteDiffs, pixelDiffs };
}

test("pixel identity ignores palette order and separates a one-pixel change", () => {
  const catalog = new Catalog(fixtureText());
  for (const id of ["tile", "tile-mirror", "tile-near", "tile-copy"]) {
    assert.deepEqual(catalog.locate(id).check.issues, [], id + " fixture must be valid");
  }
  const original = catalog.locate("tile").check;
  const mirror = catalog.locate("tile-mirror").check;
  const near = catalog.locate("tile-near").check;
  const copy = catalog.locate("tile-copy").check;

  assert.deepEqual([...rasterPixels(original.content)], [...rasterPixels(mirror.content)]);
  assert.deepEqual([...rasterPixels(original.content)], [...rasterPixels(copy.content)]);
  assert.equal(rasterSignature(original), rasterSignature(mirror));
  assert.equal(rasterSignature(original), rasterSignature(copy));
  assert.notEqual(rasterSignature(original), rasterSignature(near));

  const difference = pixelDifference(original, near);
  assert.equal(difference.pixelDiffs, 1);
  assert.equal(difference.byteDiffs, 3); // RGB of one pixel; alpha stays opaque

  const index = imageIdentityIndex(catalog);
  const group = index.groupByPosition.get(original.position);
  assert.deepEqual(group.ids, ["tile", "tile-mirror", "tile-copy"]);
  assert.deepEqual(index.groupByPosition.get(near.position).ids, ["tile-near"]);

  assert.equal(samePhysicalSheet(catalog, "tile", "tile-mirror"), true);
  assert.equal(samePhysicalSheet(catalog, "tile-mirror", "tile-copy"), true);
  assert.equal(samePhysicalSheet(catalog, "tile", "tile-near"), false);
});

test("before any hold the alternate-number registration is downloadable", () => {
  const desk = openDesk();
  desk.select("mirror", true);
  assert.equal(desk.plan().ready, true);
  const text = desk.dispatch();
  const delivery = JSON.parse(text);
  assert.deepEqual(delivery.manifest.roots, ["mirror"]);
  assert.deepEqual(delivery.manifest.payloads, ["tile-mirror-pixels"]);
});

test("holding one color sheet blocks every registration of the same physical object", () => {
  const desk = openDesk();
  desk.select("mirror", true);
  desk.select("copy", true);
  assert.equal(desk.plan().ready, true);

  desk.updateHold("tile", "Original sheet detained at the desk");

  for (const rootId of ["pier", "mirror", "copy"]) {
    assert.equal(desk.review.roots.get(rootId).closure.ready, false, rootId + " must be blocked");
  }

  const mirrorVisit = desk.review.roots.get("mirror").trace.visits
    .find(visit => visit.target === "tile-mirror");
  assert.equal(mirrorVisit.status, "blocked");
  assert.ok(mirrorVisit.reasons.some(reason =>
    reason.code === "manual-hold" &&
    reason.detail === "Original sheet detained at the desk" &&
    reason.hold?.originId === "tile"));

  const copyVisit = desk.review.roots.get("copy").trace.visits
    .find(visit => visit.target === "tile-copy");
  assert.equal(copyVisit.status, "blocked");
  assert.ok(copyVisit.reasons.some(reason => reason.detail === "Original sheet detained at the desk"));

  const plan = desk.plan();
  assert.equal(plan.ready, false);
  assert.ok(plan.refused.some(row =>
    row.root === "mirror" && row.target === "tile-mirror" && row.code === "manual-hold"));
  assert.throws(() => desk.dispatch(), /manual-hold/u);

  // The queue marks the re-registered lines as held and exposes the peer group.
  const mirrorRow = desk.queue.find(row => row.id === "tile-mirror");
  assert.equal(mirrorRow.status, "held");
  assert.deepEqual(mirrorRow.sameObjectIds, ["tile", "tile-copy"]);
  assert.equal(mirrorRow.reason, null); // no own hold on this registration
  assert.ok(mirrorRow.holdClaims.some(claim => claim.own === false && claim.originId === "tile"));

  assert.deepEqual(desk.sameObjectPeers("tile-near"), []);
});

test("the one-pixel-different sheet keeps normal handover while the group is held", () => {
  const desk = openDesk();
  desk.updateHold("tile", "Keep the exact sheet quarantine");

  assert.equal(desk.review.roots.get("near").closure.ready, true);
  desk.select("near", true);
  assert.equal(desk.plan().ready, true);

  const text = desk.dispatch();
  const delivery = JSON.parse(text);
  assert.deepEqual(delivery.manifest.roots, ["near"]);
  assert.deepEqual(delivery.manifest.payloads, ["tile-near-pixels"]);

  const receipt = receiveRelease(text);
  const deliveredNear = receipt.catalog.locate("tile-near").check;
  const sourceNear = desk.catalog.locate("tile-near").check;
  assert.equal(rasterSignature(deliveredNear), rasterSignature(sourceNear));
  assert.equal(receipt.plan.ready, true);
});

test("two registration reasons survive a selective release and the record names the survivor", () => {
  const desk = openDesk();
  desk.updateHold("tile", "Reason alpha on the original number");
  desk.updateHold("tile-mirror", "Reason beta on the alternate number");

  // Both registrations carry their own reason and the cross-propagated claim.
  const tileVisitBefore = desk.review.roots.get("pier").trace.visits
    .find(visit => visit.target === "tile");
  const mirrorVisitBefore = desk.review.roots.get("mirror").trace.visits
    .find(visit => visit.target === "tile-mirror");
  assert.ok(tileVisitBefore.reasons.some(r => r.detail === "Reason alpha on the original number"));
  assert.ok(mirrorVisitBefore.reasons.some(r => r.detail === "Reason beta on the alternate number"));

  // The original hold records are all present in the session log.
  const heldEvents = desk.journal.view("held").items;
  assert.ok(heldEvents.some(event =>
    event.subject === "tile" && event.detail === "Reason alpha on the original number"));
  assert.ok(heldEvents.some(event =>
    event.subject === "tile-mirror" && event.detail === "Reason beta on the alternate number"));

  // Release only the first registration's own hold.
  desk.updateHold("tile", "", true);

  assert.deepEqual([...desk.holds.reasons.keys()], ["tile-mirror"]);
  assert.equal(desk.holds.reasons.get("tile-mirror"), "Reason beta on the alternate number");

  // The alternate registration still isolates itself with reason beta.
  const mirrorAssessment = desk.review.roots.get("mirror");
  assert.equal(mirrorAssessment.closure.ready, false);
  const mirrorVisit = mirrorAssessment.trace.visits.find(v => v.target === "tile-mirror");
  assert.ok(mirrorVisit.reasons.some(reason =>
    reason.detail === "Reason beta on the alternate number" && reason.hold?.own === true));

  // The released registration stays blocked through the surviving reason's
  // same-object propagation, and so does the third registration.
  const tileVisit = desk.review.roots.get("pier").trace.visits
    .find(visit => visit.target === "tile");
  assert.equal(tileVisit.status, "blocked");
  assert.ok(tileVisit.reasons.some(reason =>
    reason.detail === "Reason beta on the alternate number" &&
    reason.hold?.originId === "tile-mirror" &&
    reason.hold?.own === false));
  assert.equal(desk.review.roots.get("copy").closure.ready, false);

  desk.select("pier", true);
  const plan = desk.plan();
  assert.equal(plan.ready, false);
  assert.ok(plan.refused.some(row => row.target === "tile" && row.code === "manual-hold"));
  assert.throws(() => desk.dispatch(), /manual-hold/u);

  // Structured hold records still show exactly which reason remains.
  const records = desk.holdRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0].id, "tile-mirror");
  assert.equal(records[0].reason, "Reason beta on the alternate number");
  assert.deepEqual(records[0].peers, ["tile", "tile-copy"]);
  assert.ok(records[0].claims.some(claim => claim.own && claim.reason === "Reason beta on the alternate number"));

  // The append-only lifecycle keeps the released alpha record and the active beta.
  const history = desk.holdHistory();
  assert.ok(history.some(event =>
    event.action === "held" && event.id === "tile" &&
    event.reason === "Reason alpha on the original number"));
  assert.ok(history.some(event => event.action === "cleared" && event.id === "tile"));
  assert.ok(history.some(event =>
    event.action === "held" && event.id === "tile-mirror" &&
    event.reason === "Reason beta on the alternate number"));

  // The original receiving log remains queryable for the surviving reason.
  assert.ok(desk.journal.view("all").items.some(event =>
    event.action === "held" && event.subject === "tile-mirror" &&
    event.detail === "Reason beta on the alternate number"));
});

test("lifting the last surviving own hold clears the whole physical group", () => {
  const desk = openDesk();
  desk.updateHold("tile-mirror", "Only review reason");
  assert.equal(desk.review.roots.get("pier").closure.ready, false);
  assert.equal(desk.review.roots.get("copy").closure.ready, false);

  desk.updateHold("tile-mirror", "", true);
  assert.equal(desk.holds.reasons.size, 0);
  for (const rootId of ["pier", "mirror", "copy", "near", "notice"]) {
    assert.equal(desk.review.roots.get(rootId).closure.ready, true, rootId);
  }
  desk.select("mirror", true);
  desk.select("copy", true);
  assert.equal(desk.plan().ready, true);
});

test("the identity resolver and register keep their direct contracts", () => {
  const catalog = new Catalog(fixtureText());
  const register = new HoldRegister();
  assert.throws(() => register.place(catalog, "missing-number", "note"), /one identified entry/u);
  assert.throws(() => register.place(catalog, "tile", "   "), /review note/u);
  assert.equal(register.place(catalog, "tile", "A reason"), true);
  assert.equal(register.place(catalog, "tile", "A reason"), false);
  assert.throws(() => register.clear("tile-mirror"), /no review hold/u);

  const scope = resolveHoldClaims(catalog, new Map([["tile", "Unit reason"]]));
  const mirrorClaims = scope.claimsFor("tile-mirror");
  assert.equal(mirrorClaims.length, 1);
  assert.equal(mirrorClaims[0].code, "manual-hold");
  assert.equal(mirrorClaims[0].detail, "Unit reason");
  assert.equal(mirrorClaims[0].own, false);
  assert.equal(mirrorClaims[0].originId, "tile");
  assert.deepEqual(scope.peersOf("tile").sort(), ["tile-copy", "tile-mirror"]);
  assert.deepEqual(scope.peersOf("tile-near"), []);

  register.clear("tile");
  assert.deepEqual(register.history.map(event => [event.action, event.id]), [["held", "tile"], ["cleared", "tile"]]);
});

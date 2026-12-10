import { validLabel } from "../intake/envelope.js";
import { imageIdentityIndex } from "./identity.js";

export const HOLD_REASON_CODE = "manual-hold";
export const SAME_OBJECT_CODE = "same-object-hold";

export class HoldRegister {
  constructor() {
    // Authoritative own holds: registration id -> the reviewer note for that
    // registration. Cross-registration propagation is derived from this map
    // together with the catalog's pixel identity groups.
    this.reasons = new Map();
    // Append-only lifecycle of own hold placements/lifts. The desk journal is
    // the user-facing audit log; this ledger keeps the same facts next to the
    // register so the remaining reason after a selective release is always
    // traceable.
    this.history = [];
  }

  place(catalog, id, input) {
    const found = catalog.locate(id);
    if (found.code) {
      throw new Error("A hold requires one identified entry");
    }
    if (found.check.issues.length) {
      throw new Error("Entry already isolated by inspection");
    }
    const reason = typeof input === "string" ? input.trim() : "";
    if (!validLabel(reason)) {
      throw new Error("Provide a review note of one to 96 characters");
    }
    const previous = this.reasons.get(id);
    if (previous === reason) {
      return false;
    }
    this.reasons.set(id, reason);
    this.history.push({
      sequence: this.history.length + 1,
      action: "held",
      id,
      reason
    });
    return true;
  }

  clear(id) {
    if (!this.reasons.has(id)) {
      throw new Error("This entry has no review hold");
    }
    const reason = this.reasons.get(id);
    this.reasons.delete(id);
    this.history.push({
      sequence: this.history.length + 1,
      action: "cleared",
      id,
      reason
    });
  }

  /** Current own holds as plain records, including same-object peers. */
  activeRecords(catalog) {
    const scope = resolveHoldClaims(catalog, this.reasons);
    return [...this.reasons.entries()].map(([id, reason]) => ({
      id,
      reason,
      peers: scope.peersOf(id),
      claims: scope.claimsFor(id).map(claim => ({
        originId: claim.originId,
        own: claim.own,
        reason: claim.detail
      }))
    }));
  }

  impact(before, after) {
    const lost = [];
    const gained = [];
    const unchangedBlocked = [];
    for (const [rootId, assessment] of after.roots) {
      const wasReady = before.roots.get(rootId).closure.ready;
      const ready = assessment.closure.ready;
      if (wasReady && !ready) {
        lost.push(rootId);
      } else if (!wasReady && ready) {
        gained.push(rootId);
      } else if (!ready) {
        unchangedBlocked.push(rootId);
      }
    }
    return { lost, gained, unchangedBlocked };
  }
}

/**
 * Resolve the effective hold claims for every registration.
 *
 * An own hold on a color sheet isolates every registration that displays the
 * exact same pixels (even when the palette order or the booking id differs).
 * Each claim keeps the originating registration id and its original reason
 * text, so when one registration's own hold is lifted the other registrations'
 * reasons keep isolating the whole physical-object group.
 *
 * The returned scope exposes claimsFor(id) for the tracer and Map-like
 * has/get helpers so older callers passing a plain Map keep working.
 */
export function resolveHoldClaims(catalog, ownReasons) {
  const reasons = ownReasons instanceof Map ? ownReasons : new Map();
  const identity = imageIdentityIndex(catalog);
  const claimsById = new Map();

  const addClaim = (id, claim) => {
    if (!id) {
      return;
    }
    const list = claimsById.get(id) ?? [];
    const duplicate = list.some(existing =>
      existing.originId === claim.originId && existing.detail === claim.detail);
    if (!duplicate) {
      list.push(claim);
    }
    claimsById.set(id, list);
  };

  for (const [sourceId, rawReason] of reasons) {
    const reason = String(rawReason ?? "");
    addClaim(sourceId, {
      code: HOLD_REASON_CODE,
      detail: reason,
      reason,
      own: true,
      originId: sourceId
    });

    const located = catalog.locate(sourceId);
    if (located.code || located.check.kind !== "image" || !located.check.content) {
      continue;
    }
    const group = identity.groupByPosition.get(located.check.position);
    if (!group) {
      continue;
    }
    for (const position of group.positions) {
      const targetId = catalog.inspections[position].id;
      if (targetId === sourceId) {
        continue;
      }
      addClaim(targetId, {
        code: HOLD_REASON_CODE,
        detail: reason,
        reason,
        own: false,
        originId: sourceId,
        signature: group.signature
      });
    }
  }

  return {
    identity,
    claimsById,
    claimsFor(id) {
      return claimsById.get(id) ?? [];
    },
    groupFor(id) {
      const located = catalog.locate(id);
      if (located.code) {
        return null;
      }
      return identity.groupByPosition.get(located.check.position) ?? null;
    },
    peersOf(id) {
      const group = this.groupFor(id);
      return group ? group.ids.filter(other => other !== id) : [];
    },
    has(id) {
      return claimsById.has(id);
    },
    get(id) {
      return claimsById.get(id)?.[0]?.detail;
    }
  };
}

/**
 * Read-time effects (effective_at, supports, proof_current, lineage).
 * Published bytes never change, so expiry is applied when the catalogue is read.
 */
import { DIMENSIONS, type AdvertisedPrice, type Assessment, type Bundle, type Entry, type Publication } from "./model.js";

const at = (t: string | null | undefined): number | null => (t ? Date.parse(t) : null);
const oneOf = (v: string, set: string[]) => set.includes(v);

function supports(p: Publication, dimension: string, now: number): boolean {
  const observed = at(p.observed_at);
  const valid = at(p.valid_until);
  return (
    p.verification_state === "evaluated" &&
    p.source_class !== "catalog" &&
    Date.parse(p.published_at) <= now &&
    observed !== null &&
    observed <= now &&
    valid !== null &&
    valid > now &&
    p.findings.some((f) => f.dimension === dimension && f.status === "passed")
  );
}

function proofCurrent(p: Publication, now: number): boolean {
  const s = p.integrity.proof_summary;
  return (
    p.integrity.proof_state === "verified_summary" &&
    !!s &&
    Date.parse(s.verified_at) <= now &&
    Date.parse(s.valid_until) > now
  );
}

/** Mutates `bundle` in place to its effective state at `now` (ms since epoch). */
export function applyEffectiveState(bundle: Bundle, now: number): void {
  const expired = (t: string | null | undefined) => {
    const v = at(t);
    return v !== null && v <= now;
  };
  const evidence = new Map(bundle.evidence.map((p) => [p.publication_id, p]));

  for (const a of bundle.assessments) {
    if (expired(a.valid_until) && oneOf(a.state, ["assessed", "partial"])) a.state = "stale";
    for (const d of DIMENSIONS.map((name) => a.dimensions[name])) {
      const evidenceExpired = d.evidence_refs.some((id) => {
        const p = evidence.get(id);
        return (
          !!p &&
          (expired(p.valid_until) ||
            (p.integrity.proof_state === "verified_summary" && expired(p.integrity.proof_summary?.valid_until)))
        );
      });
      if ((expired(d.valid_until) || evidenceExpired) && oneOf(d.status, ["passed", "failed", "inconclusive"])) {
        d.status = "stale";
        if (!d.reason_codes.includes("observation_expired")) {
          if (d.reason_codes.length === 8) d.reason_codes.pop();
          d.reason_codes.push("observation_expired");
        }
        if (oneOf(a.state, ["assessed", "partial"])) a.state = "stale";
      }
    }
    for (const m of a.metrics) {
      if (expired(m.valid_until) && m.state === "available") {
        m.state = "stale";
        if (oneOf(a.state, ["assessed", "partial"])) a.state = "stale";
      }
    }
  }

  for (const p of bundle.advertised_prices) {
    if (expired(p.valid_until) && p.state === "available") p.state = "stale";
  }

  const assessments = new Map(bundle.assessments.map((a) => [a.assessment_id, a]));
  for (const e of bundle.entries) {
    if (e.tier && expired(e.tier.valid_until)) e.tier = null;
    const a = e.assessment_ref ? assessments.get(e.assessment_ref) : undefined;
    if (a) {
      e.assessment_state = a.state;
      if (a.state !== "assessed") e.tier = null;
    }
    if (oneOf(e.provider.identity_state, ["operator_confirmed", "cryptographically_confirmed"])) {
      const crypto = e.provider.identity_state === "cryptographically_confirmed";
      const current =
        e.provider.identity_evidence_refs.length > 0 &&
        e.provider.identity_evidence_refs.every((id) => {
          const p = evidence.get(id);
          return !!p && supports(p, "identity", now) && (!crypto || proofCurrent(p, now));
        });
      if (!current) e.provider.identity_state = "source_reported";
    }
  }
}

/** Lineage: a projection belongs to this exact entry revision. */
export function sameLineage(
  entry: Entry,
  ref: { entry_id: string; entry_revision: string; endpoint_version_id: string; listing_version_id?: string | null },
): boolean {
  return (
    ref.entry_id === entry.entry_id &&
    ref.entry_revision === entry.entry_revision &&
    ref.endpoint_version_id === entry.endpoint.endpoint_version_id &&
    (ref.listing_version_id ?? null) === (entry.listing?.listing_version_id ?? null)
  );
}

/** The assessment and advertised price an entry points to, if their lineage matches. */
export function projectionsFor(
  bundle: Bundle,
  entry: Entry,
): { assessment: Assessment | null; price: AdvertisedPrice | null } {
  const pick = <T extends { entry_id: string; entry_revision: string; endpoint_version_id: string; listing_version_id?: string | null }>(
    rows: T[],
  ): T | null => {
    // Exactly one match is required; anything else is treated as unavailable.
    if (rows.length !== 1) return null;
    return sameLineage(entry, rows[0]) ? rows[0] : null;
  };
  return {
    assessment: entry.assessment_ref
      ? pick(bundle.assessments.filter((a) => a.assessment_id === entry.assessment_ref))
      : null,
    price: entry.price_ref
      ? pick(bundle.advertised_prices.filter((p) => p.advertised_price_id === entry.price_ref))
      : null,
  };
}

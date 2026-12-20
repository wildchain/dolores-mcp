/**
 * The published public catalogue bundle.
 *
 * Only the fields this server reads are declared. Unknown fields pass through
 * untouched, so the format can grow without breaking this reader.
 */
import { z } from "zod";

const time = z.string(); // RFC 3339, compared via Date.parse
const optTime = time.nullable().optional();

export const choiceSchema = z.object({ id: z.string(), label: z.string() }).passthrough();

export const tierDefinitionSchema = z
  .object({ id: z.string(), label: z.string(), policy_id: z.string(), policy_version: z.string(), description: z.string() })
  .passthrough();

export const discoverySchema = z
  .object({
    data_mode: z.string(),
    categories: z.array(choiceSchema),
    capabilities: z.array(choiceSchema),
    protocols: z.array(choiceSchema),
    networks: z.array(choiceSchema),
    tiers: z.array(tierDefinitionSchema),
    generated_at: time,
  })
  .passthrough();

export const sourceMetadataSchema = z
  .object({
    service_id: z.string(),
    slug: z.string(),
    service_domain: z.string(),
    provider_domain: z.string(),
    service_description: z.string().nullable().optional(),
    endpoint_description: z.string().nullable().optional(),
    category: z.string(),
    tags: z.array(z.string()),
    website_url: z.string().nullable().optional(),
    documentation_url: z.string().nullable().optional(),
  })
  .passthrough();

export const entrySchema = z
  .object({
    entry_id: z.string(),
    entry_revision: z.string(),
    provider: z
      .object({ provider_id: z.string(), name: z.string(), identity_state: z.string(), identity_evidence_refs: z.array(z.string()) })
      .passthrough(),
    service: z.object({ service_id: z.string(), name: z.string() }).passthrough(),
    endpoint: z
      .object({
        endpoint_id: z.string(),
        endpoint_version_id: z.string(),
        method: z.string(),
        url: z.string().nullable().optional(),
        verification_class: z.string(),
      })
      .passthrough(),
    listing: z
      .object({
        listing_id: z.string(),
        listing_version_id: z.string(),
        marketplace_id: z.string(),
        marketplace_name: z.string(),
        source_url: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    description: z.string().nullable().optional(),
    category_id: z.string(),
    capability_ids: z.array(z.string()),
    protocol_ids: z.array(z.string()),
    network_ids: z.array(z.string()),
    source_metadata: sourceMetadataSchema.nullable().optional(),
    assessment_state: z.string(),
    tier: z
      .object({ id: z.string(), label: z.string(), policy_id: z.string(), policy_version: z.string(), awarded_at: time, valid_until: time })
      .passthrough()
      .nullable()
      .optional(),
    latest_measurement_at: optTime,
    assessment_ref: z.string().nullable().optional(),
    price_ref: z.string().nullable().optional(),
  })
  .passthrough();

const dimensionSchema = z
  .object({ status: z.string(), valid_until: optTime, reason_codes: z.array(z.string()), evidence_refs: z.array(z.string()) })
  .passthrough();

export const DIMENSIONS = [
  "identity",
  "provenance",
  "payment_compatibility",
  "settlement",
  "delivery",
  "schema",
  "correctness",
] as const;
export type DimensionName = (typeof DIMENSIONS)[number];

const metricSchema = z
  .object({
    id: z.string(),
    state: z.string(),
    value: z.number().nullable().optional(),
    unit: z.string(),
    valid_until: optTime,
    sample_count: z.number().nullable().optional(),
  })
  .passthrough();

export const assessmentSchema = z
  .object({
    assessment_id: z.string(),
    entry_id: z.string(),
    entry_revision: z.string(),
    endpoint_version_id: z.string(),
    listing_version_id: z.string().nullable().optional(),
    state: z.string(),
    valid_until: optTime,
    dimensions: z.object(Object.fromEntries(DIMENSIONS.map((d) => [d, dimensionSchema])) as Record<DimensionName, typeof dimensionSchema>).passthrough(),
    metrics: z.array(metricSchema),
    limitations: z.array(z.string()),
  })
  .passthrough();

export const advertisedPriceSchema = z
  .object({
    advertised_price_id: z.string(),
    entry_id: z.string(),
    entry_revision: z.string(),
    endpoint_version_id: z.string(),
    listing_version_id: z.string().nullable().optional(),
    kind: z.string(),
    amount: z.string().nullable().optional(),
    currency: z.string().nullable().optional(),
    asset_id: z.string().nullable().optional(),
    network_id: z.string().nullable().optional(),
    billing_unit: z.string(),
    billing_unit_label: z.string().nullable().optional(),
    valid_until: optTime,
    state: z.string(),
  })
  .passthrough();

export const publicationSchema = z
  .object({
    publication_id: z.string(),
    entry_id: z.string(),
    source_class: z.string(),
    observed_at: optTime,
    published_at: time,
    valid_until: optTime,
    verification_state: z.string(),
    findings: z.array(z.object({ dimension: z.string(), status: z.string() }).passthrough()),
    integrity: z
      .object({
        proof_state: z.string(),
        proof_summary: z.object({ verified_at: time, valid_until: time }).passthrough().nullable().optional(),
      })
      .passthrough(),
    settlement: z.object({ valid_until: optTime }).passthrough().nullable().optional(),
  })
  .passthrough();

export const bundleSchema = z
  .object({
    metadata: discoverySchema,
    as_of: time,
    entries: z.array(entrySchema),
    assessments: z.array(assessmentSchema),
    advertised_prices: z.array(advertisedPriceSchema),
    evidence: z.array(publicationSchema),
  })
  .passthrough();

export type Bundle = z.infer<typeof bundleSchema>;
export type Entry = z.infer<typeof entrySchema>;
export type Assessment = z.infer<typeof assessmentSchema>;
export type AdvertisedPrice = z.infer<typeof advertisedPriceSchema>;
export type Publication = z.infer<typeof publicationSchema>;
export type Discovery = z.infer<typeof discoverySchema>;

export function parseBundle(value: unknown): Bundle {
  return bundleSchema.parse(value);
}

/**
 * Industries an organization can declare at sign-up. Feature modules use the
 * industry to seed sensible defaults (qualification questions, support
 * departments). Adding an industry: add it here, then optionally add presets
 * in the feature modules; modules fall back to "generic".
 */
export const INDUSTRIES = ["generic", "real_estate", "saas", "ecommerce", "healthcare"] as const;

export type Industry = (typeof INDUSTRIES)[number];

export const INDUSTRY_LABELS: Record<Industry, string> = {
  generic: "Generic business",
  real_estate: "Real estate",
  saas: "Software / SaaS",
  ecommerce: "E-commerce / retail",
  healthcare: "Healthcare",
};

import type { z } from "zod";
import type { Industry } from "../config/industries";
import {
  customerServiceSettingsSchema,
  defaultCustomerServiceSettings,
  type CustomerServiceSettings,
} from "../modules/customerService/customerService.settings";
import {
  defaultLeadQualifierSettings,
  leadQualifierSettingsSchema,
  type LeadQualifierSettings,
} from "../modules/leadQualifier/leadQualifier.settings";

/**
 * Registry of opt-in product features. An organization can enable any
 * combination. Each feature owns its settings schema and industry defaults;
 * the organization stores them in feature_settings[featureKey].
 *
 * Adding a feature: create its module with a *.settings.ts, register it here,
 * and set `feature` on its AppModule so its routes are gated automatically.
 */
export const FEATURE_KEYS = ["leadQualifier", "customerService"] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export interface FeatureSettings {
  leadQualifier: LeadQualifierSettings;
  customerService: CustomerServiceSettings;
}

interface FeatureDefinition<K extends FeatureKey> {
  key: K;
  label: string;
  description: string;
  settingsSchema: z.ZodType<FeatureSettings[K]>;
  defaults: (industry: Industry) => FeatureSettings[K];
}

export const FEATURES: { [K in FeatureKey]: FeatureDefinition<K> } = {
  leadQualifier: {
    key: "leadQualifier",
    label: "AI lead qualifier",
    description: "AI voice agent that calls uploaded leads, qualifies them and books appointments.",
    settingsSchema: leadQualifierSettingsSchema as z.ZodType<LeadQualifierSettings>,
    defaults: defaultLeadQualifierSettings,
  },
  customerService: {
    key: "customerService",
    label: "AI customer service",
    description:
      "AI chat agent that answers customers from your knowledge base and escalates to the right team when a human is needed.",
    settingsSchema: customerServiceSettingsSchema as z.ZodType<CustomerServiceSettings>,
    defaults: defaultCustomerServiceSettings,
  },
};

export const isFeatureKey = (value: string): value is FeatureKey => (FEATURE_KEYS as readonly string[]).includes(value);

export const defaultFeatureSettings = (industry: Industry): FeatureSettings => ({
  leadQualifier: FEATURES.leadQualifier.defaults(industry),
  customerService: FEATURES.customerService.defaults(industry),
});

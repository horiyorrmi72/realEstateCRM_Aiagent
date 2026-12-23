import type { PaymentProviderKey } from "../billing.schema";
import { flutterwaveProvider } from "./flutterwave";
import { interswitchProvider } from "./interswitch";
import { paystackProvider } from "./paystack";
import { stripeProvider } from "./stripe";
import type { PaymentProvider } from "./types";

/** Registry of payment providers. Add an adapter here to offer it to organizations. */
export const PROVIDERS: Record<PaymentProviderKey, PaymentProvider> = {
  stripe: stripeProvider,
  paystack: paystackProvider,
  flutterwave: flutterwaveProvider,
  interswitch: interswitchProvider,
};

export const availableProviders = () => Object.values(PROVIDERS).filter((p) => p.isConfigured());

import { assertPublicUrl, httpJson, HttpCallError } from "../../integrations/http";
import type { AgentBrief } from "./agentBrief";

/**
 * Client for the outbound call server (the voice-AI dialer). The server
 * places the call with the given agent and reports back to our webhooks:
 *   webhooks.callStarted   { call_id, metadata }
 *   webhooks.callCompleted { call_id, status, summary, transcript, ... , metadata }
 * `metadata` is echoed back so results map to the right contact and tenant.
 */
export interface DialRequest {
  callServerUrl: string;
  name: string;
  phoneNumber: string;
  email: string | null;
  agentId?: string;
  fromNumber?: string;
  /** Per-call instructions, scope and tools for the voice agent. */
  agent: AgentBrief;
  metadata: { organizationId: string; outboundContactId: string };
  webhooks: { callStarted: string; callCompleted: string };
}

export class DialError extends Error {
  constructor(
    message: string,
    /** false when retrying cannot help (4xx: bad number, bad config). */
    public readonly retryable: boolean
  ) {
    super(message);
  }
}

export const dial = async ({ callServerUrl, ...payload }: DialRequest): Promise<void> => {
  try {
    await assertPublicUrl(callServerUrl);
  } catch (err) {
    throw new DialError(`Call server URL rejected: ${(err as Error).message}`, false);
  }
  try {
    await httpJson(callServerUrl, { json: payload, timeoutMs: 20_000 });
  } catch (err) {
    if (err instanceof HttpCallError) {
      const retryable = err.status >= 500 || err.status === 429;
      throw new DialError(`Call server responded ${err.status}`, retryable);
    }
    throw new DialError(`Call server unreachable: ${(err as Error).message}`, true);
  }
};

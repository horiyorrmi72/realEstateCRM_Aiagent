import Retell from "retell-sdk";
import { env } from "../../config/env";
import { badRequest, notFound, serviceUnavailable } from "../../lib/errors";
import { parseTranscript } from "./transcript";

/**
 * Inbound calls answered by the organization's Retell agent. Data is read
 * live from Retell, filtered to the organization's own agent id, so one
 * tenant can never list another tenant's calls.
 */
let client: Retell | undefined;
const retell = () => {
  if (!env.RETELL_API_KEY) throw serviceUnavailable("Inbound calls are not configured (RETELL_API_KEY)");
  client ??= new Retell({ apiKey: env.RETELL_API_KEY });
  return client;
};

const requireAgent = (agentId: string | undefined) => {
  if (!agentId) throw badRequest("Set leadQualifier.inboundAgentId in the organization settings first");
  return agentId;
};

const shape = (call: {
  call_id: string;
  agent_id: string;
  call_status: string;
  start_timestamp?: number;
  end_timestamp?: number;
  duration_ms?: number;
  recording_url?: string;
  disconnection_reason?: string;
  call_analysis?: { call_summary?: string; user_sentiment?: string; call_successful?: boolean };
  from_number?: string;
  transcript?: string;
}) => ({
  callId: call.call_id,
  status: call.call_status,
  callerNumber: call.from_number ?? null,
  startedAt: call.start_timestamp ? new Date(call.start_timestamp) : null,
  endedAt: call.end_timestamp ? new Date(call.end_timestamp) : null,
  durationSeconds: call.duration_ms != null ? Math.round(call.duration_ms / 1000) : null,
  recordingUrl: call.recording_url ?? null,
  disconnectionReason: call.disconnection_reason ?? null,
  summary: call.call_analysis?.call_summary ?? null,
  sentiment: call.call_analysis?.user_sentiment ?? null,
  successful: call.call_analysis?.call_successful ?? null,
  transcript: call.transcript !== undefined ? parseTranscript(call.transcript) : undefined,
});

export const listInboundCalls = async (inboundAgentId: string | undefined, limit: number, cursor?: string) => {
  const agentId = requireAgent(inboundAgentId);
  const res = await retell().call.list({
    filter_criteria: { agent: [{ agent_id: agentId }] },
    limit,
    sort_order: "descending",
    pagination_key: cursor,
  });
  return {
    data: res.items.map((c) => shape(c as Parameters<typeof shape>[0])),
    nextCursor: res.has_more ? ((res as { pagination_key?: string }).pagination_key ?? null) : null,
  };
};

export const getInboundCall = async (inboundAgentId: string | undefined, callId: string) => {
  const agentId = requireAgent(inboundAgentId);
  const call = await retell().call.retrieve(callId);
  // Never reveal another tenant's call: treat a foreign agent's call as not found.
  if (call.agent_id !== agentId) throw notFound("Call");
  return shape(call as Parameters<typeof shape>[0]);
};

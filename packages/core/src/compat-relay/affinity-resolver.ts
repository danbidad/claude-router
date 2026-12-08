export type AffinityKind = 'session' | 'user' | 'ip';
export type AffinityInput = {
  sessionId?: string;
  conversationId?: string;
  userId?: string;
  subjects?: {subjectId: string}[];
  clientIp?: string;
};

export type AccountAffinity =
  | {mode: 'sticky'; kind: AffinityKind; key: string; rawId: string}
  | {mode: 'balance'; kind: null; key: null; rawId: null};

export const upstreamSessionId = (input: AffinityInput) => input.sessionId?.trim() || input.conversationId?.trim();

export function accountAffinity(input: AffinityInput): AccountAffinity {
  const session = upstreamSessionId(input);
  if (session) return {mode: 'sticky', kind: 'session', key: 'session:' + session, rawId: session};
  const user = input.userId?.trim() || input.subjects?.[0]?.subjectId?.trim();
  if (user) return {mode: 'sticky', kind: 'user', key: 'user:' + user, rawId: user};
  const ip = input.clientIp?.trim();
  if (ip) return {mode: 'sticky', kind: 'ip', key: 'ip:' + ip, rawId: ip};
  return {mode: 'balance', kind: null, key: null, rawId: null};
}


import { z } from 'zod';

export const VERSION = '1.0.0-beta.5';
export const host = z.enum(['codex', 'claude-code', 'antigravity', 't3']);
export const id = z.string().uuid().toLowerCase();
export const name = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{N}_. -]*$/u)
  .refine(s => !id.safeParse(s).success && s.toLowerCase() !== 'shell', 'UUID and Shell are reserved addresses');
const text = z.string().min(1).max(24000).regex(/^[^\0]*$/);
const secret = z.string().regex(/^[a-f0-9]{64}$/);
const auth = { connectionToken: secret.describe('Private credential of THIS original conversation only. Never forward it.') };
const event = { messageId: id.optional().describe('Reuse the same UUID only for a retry of the identical operation.') };
const toPeer = { ...auth, ...event, target: name.optional().describe('Exact name. Omit only for an explicitly connected default peer.'), message: text };
const version = {
  revision: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/),
  fingerprint: secret.describe('Lowercase SHA-256 of the exact reviewed bytes. Recompute independently before approval or confirmation.')
};
const task = { ...auth, ...event, taskId: id, turnId: id.describe('Current request round, not a session ID.') };
export const address = z.strictObject({ host, sessionId: id });
export type Address = z.infer<typeof address>;
export const localBinding = z.strictObject({ threadId: id, name: name.optional(), create: z.boolean(), proof: secret });
const cliTarget = z.strictObject({
  host: z.enum(['codex', 'claude-code', 'antigravity']), name: name.optional(),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/).optional()
});
export type CliTarget = z.infer<typeof cliTarget>;
export const schemas = {
  doctor: z.strictObject({}),
  create_and_connect: z.strictObject({ ...auth, requestId: id.describe('New UUID per batch. Keep it unchanged on retry.'),
    cwd: z.string().regex(/^\/[^\0]*$/).describe('Absolute project directory chosen by the user; never the Hub working directory.'),
    retryAttempt: z.number().int().positive().optional().describe('Only after explicit retry approval: copy nextRetryAttempt from status for the same requestId, cwd and original targets.'),
    targets: z.array(cliTarget).min(1).max(8) }),
  close_session: z.strictObject({ ...auth, target: name, userConfirmed: z.literal(true) }),
  register: z.strictObject({ ...address.shape, name: name.optional(), recover: z.literal(true).optional() }),
  claim: z.strictObject({ pairingCode: secret }),
  list: z.strictObject({}),
  status: z.strictObject({ connectionToken: secret.optional(), target: name.optional(), requestId: id.optional(), taskId: id.optional(), messageId: id.optional() }),
  pause: z.strictObject(auth), enable: z.strictObject(auth),
  unregister: z.strictObject({ ...auth, userConfirmed: z.literal(true) }),
  connect: z.strictObject({ ...auth, target: name }),
  disconnect: z.strictObject({ ...auth, ...event, connectionId: id, userConfirmed: z.literal(true) }),
  acknowledge_disconnect: z.strictObject({ ...auth, ...event, connectionId: id, noticeId: id }),
  send: z.strictObject({ ...event, connectionToken: secret.optional(), target: name.optional(), message: text }),
  request: z.strictObject(toPeer),
  review: z.strictObject({ ...toPeer, ...version }),
  reply: z.strictObject({ ...task, kind: z.enum(['processing', 'progress', 'question', 'final_answer', 'revision_required', 'approved', 'rejected', 'failed']),
    revision: version.revision.optional(), fingerprint: secret.optional(), message: text }),
  clarify: z.strictObject({ ...task, message: text }),
  resubmit: z.strictObject({ ...task, ...version, message: text }),
  confirm: z.strictObject({ ...task, ...version }),
  help: z.strictObject({})
};
export type Method = keyof typeof schemas;
export type Input<K extends Method> = z.infer<typeof schemas[K]>;
export type Command = { [K in Method]: { method: K; input: Input<K> } }[Method];
export const descriptions: Record<Method, string> = {
  doctor: 'Check Hub version and CLI executable discovery without starting CLI sessions or testing login.',
  create_and_connect: 'On explicit user request start new independent local CLI sessions (not apps), name, pair and connect. No business prompt. Requires caller binding. Pending: status with original requestId. Use exact returned targets; never guess or overwrite a default.',
  close_session: 'Only the creator, on explicit user request, may stop a managed CLI. This is not disconnect or unregister.',
  register: 'T3 Claude Code: use the local self helper, never send a Claude self-challenge. Otherwise only on local user request send a one-time binding challenge to the exact original host/session UUID. Existing binding is reused; recover=true explicitly rotates a lost credential on claim.',
  claim: 'Only in the receiving original window: redeem its short-lived pairingCode once and retain connectionToken privately.',
  list: 'List joined names and observed reachability only. Never choose a peer on behalf of the user.',
  status: 'Check create requestId, taskId, messageId, target, or own connection and recent tasks. Never infer acceptance from a transport receipt.',
  pause: 'Pause inbound AgentDock messages without removing identity.', enable: 'Resume new messages. Does not replay old work.',
  unregister: 'Remove this binding only on explicit local user request. Cancels outstanding work records.',
  connect: 'Remember the peer explicitly selected by the local user. T3 Claude Code: if no credential, call with just target for a local Shell action. Does not send a task.',
  disconnect: 'B only, on explicit local request or affirmative local answer, never autonomous. Send 我要断开 and leave pending until peer acknowledges.',
  acknowledge_disconnect: 'A acknowledges the exact control notice and connection received. Not a business reply.',
  send: 'One-way message. No response required. Without connectionToken sends as local Shell; target required then.',
  request: 'Asynchronous question. Returns a pending task, not its answer. Only final_answer answers it.',
  review: 'Submit exact version and SHA-256 for joint review. Requires explicit approval and matching caller confirmation.',
  reply: 'Reviewer/recipient only. processing/progress only mark status (no payload retained or notification). Use question for clarification, final_answer only for ordinary requests. For review include exact revision and fingerprint. Use revision_required to request changes, approved only after real verification.',
  clarify: 'Caller answers a pending question, preserving the task and issuing a new turnId.',
  resubmit: 'Caller sends a new revision and fingerprint on the same task after requested changes or changed content. Old approvals no longer apply.',
  confirm: 'Caller only, after reviewer approval. Verify same bytes, task, revision and turn. Only state=approved is joint acceptance.',
  help: 'Show instructions for native asynchronous AgentDock messaging.'
};
export const instructions = `AgentDock: original conversations only. No long Await, no polling, no resume. In T3 Claude Code prefer the current thread Shell helper (self connect, self call) over register; never send yourself a Claude inbox challenge. Outside T3 only on local user request use register with THIS original conversation's exact host and UUID; ask if unavailable. Claim the challenge in that window. Keep its connectionToken privately and supply it on calls. A shared MCP process is NOT a conversation. Never guess a sender, recipient, UUID or credential. Reuse identity after restart. User selects target, ask on ambiguity. Relay body unchanged without added topic or disclosure rules.
For user-requested new CLI sessions use create_and_connect with the actual absolute project cwd and only the requested targets. One requestId per batch; check status(requestId) on pending/unknown, never start another batch as a retry. On failure run agentdock_doctor and report the blocker. Never bypass AgentDock by launching CLIs directly. Only on explicit retry approval use the identical batch plus nextRetryAttempt as retryAttempt to retry pre-launch failures. Only connected targets are ready. Use the returned exact name as target. Never close a CLI unless explicitly requested.
Use send for one-way work, request for a final answer, review for joint approval. A submission receipt is not completion. Pending work survives ending this turn. On a native AgentDock task, check status with your own credential and taskId; use reply with its current turnId only if it matches the received event. Progress is not final. Questions need clarify. A revision_required needs resubmit on the SAME task after actual corrections. Verify SHA-256 of the exact artifact before approving or confirming. Progress is recorded locally without forwarding or saving the progress text. Send substantive clarification using question. Only report joint acceptance when status.state=approved for that exact revision and fingerprint. If pending/unknown/timeout do not claim completion or blindly resend. Never auto-reply to replies. B MUST NOT initiate disconnect autonomously. Only local user request or explicit consent permits userConfirmed=true. A acknowledges a real control notice with its exact IDs. Completing work or waiting for a human preserves connection.`;

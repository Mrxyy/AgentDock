import { randomUUID } from 'node:crypto';
import type { Command } from './protocol.js';

type State = 'awaiting_answer' | 'awaiting_review' | 'processing' | 'needs_input' | 'revision_required' | 'reviewer_approved' | 'approved' | 'answered' | 'failed' | 'rejected' | 'cancelled';
export type Task = {
  taskId: string; turnId: string; caller: string; receiver: string;
  mode: 'request' | 'review'; state: State;
  revision?: string; fingerprint?: string;
};
export type TaskAction = Extract<Command, { method: 'reply' | 'clarify' | 'confirm' | 'resubmit' }>;
export function newTask(cmd: Extract<Command, { method: 'review' | 'request' }>, caller: string, receiver: string): Task {
  const ids = { taskId: randomUUID(), turnId: randomUUID(), caller, receiver };
  return cmd.method === 'review'
    ? { ...ids, mode: 'review', state: 'awaiting_review', revision: cmd.input.revision, fingerprint: cmd.input.fingerprint }
    : { ...ids, mode: 'request', state: 'awaiting_answer' };
}

// No transport receipt, heartbeat, timeout or arbitrary text can advance this machine.
export function advance(t: Task, cmd: TaskAction, sender: string): Task {
  if (sender !== (cmd.method === 'reply' ? t.receiver : t.caller)) throw new Error('Wrong task participant');
  if (t.turnId !== cmd.input.turnId) throw new Error('Stale turnId; check current task status');
  const review = t.mode === 'review';
  if (cmd.method === 'reply' || cmd.method === 'confirm') {
    if (cmd.input.revision !== t.revision || cmd.input.fingerprint !== t.fingerprint) throw new Error('Revision/fingerprint mismatch');
  }
  switch (cmd.method) {
    case 'clarify':
      if (t.state !== 'needs_input') throw new Error('No outstanding question');
      return { ...t, turnId: randomUUID(), state: review ? 'awaiting_review' : 'awaiting_answer' };
    case 'resubmit': {
      if (!review || !['revision_required', 'reviewer_approved'].includes(t.state)) throw new Error('Not awaiting a revised artifact');
      const { revision, fingerprint } = cmd.input;
      if (revision === t.revision || fingerprint === t.fingerprint) throw new Error('Resubmit requires a new version and changed bytes');
      return { ...t, turnId: randomUUID(), state: 'awaiting_review', revision, fingerprint };
    }
    case 'confirm':
      if (!review || t.state !== 'reviewer_approved') throw new Error('Matching reviewer approval required');
      return { ...t, state: 'approved' };
    case 'reply': {
      if (!['awaiting_answer', 'awaiting_review', 'processing'].includes(t.state)) throw new Error('Not waiting for a reply from this participant');
      const { kind } = cmd.input;
      if (review && kind === 'final_answer') throw new Error('A final answer is not review approval');
      if (!review && ['revision_required', 'approved', 'rejected'].includes(kind)) throw new Error('Not a review task');
      const states = { processing: 'processing', progress: 'processing', question: 'needs_input', failed: 'failed',
        final_answer: 'answered', revision_required: 'revision_required', approved: 'reviewer_approved', rejected: 'rejected' } as const;
      return { ...t, state: states[kind] };
    }
  }
}

export function taskView(task: Task) {
  const { caller, receiver, ...publicTask } = task;
  return { ...publicTask, jointlyApproved: task.state === 'approved' };
}

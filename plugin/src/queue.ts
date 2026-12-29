import { classify, type TaskState } from '../../shared/model.ts';
export type Task = {
  operationId: string;
  userId: string;
  profileId: string;
  state: TaskState;
  error?: string;
  snapshot?: string;
  pack?: string;
  singleOnly?: boolean;
  repairVersion?: number;
  kind?: 'upload' | 'download';
  groupId?: string;
  attachmentKey?: string;
  // A committed local add or a checked repair of the creator's own attachment.
  auto?: { generation: string; observedAt: number; retry: boolean };
  attempts?: number;
  nextAttemptAt?: number;
  parentItemKey?: string | null;
};
export function failed(task: Task, code: string, now = Date.now(), retryAfterMs = 0) {
  task.state = classify(code);
  task.error = code;
  task.attempts = (task.attempts || 0) + 1;
  const backoff =
    task.auto && code === 'waiting_metadata'
      ? 8000
      : Math.min(60000, 2000 * 2 ** Math.min(task.attempts - 1, 5));
  if (
    task.auto &&
    !task.auto.retry &&
    task.state === 'retry_wait' &&
    !['plugin_stopped', 'sync_busy', 'source_changing', 'update_required'].includes(code)
  )
    task.state = 'blocked';
  if (automatic(task)) task.nextAttemptAt = now + Math.max(backoff, retryAfterMs);
  else delete task.nextAttemptAt;
}
export function automatic(task: Task) {
  return ['waiting_metadata', 'retry_wait', 'staged', 'uploading', 'verifying'].includes(task.state);
}
export function due(task: Task, userId: string, profileId: string, now = Date.now()) {
  return (
    task.userId === userId &&
    task.profileId === profileId &&
    automatic(task) &&
    (task.nextAttemptAt || 0) <= now
  );
}
export function ready(task: Task) {
  task.state = 'ready';
  delete task.pack;
  delete task.singleOnly;
  delete task.repairVersion;
  task.attempts = 0;
  delete task.error;
  delete task.nextAttemptAt;
}

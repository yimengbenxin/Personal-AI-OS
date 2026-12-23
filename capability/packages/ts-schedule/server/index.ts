import {common, object, result, unmapped, type ResultInput} from '../../ts-host/result.ts';
export function mapResult(input: ResultInput) {
  const base = common(input); if (base) return base;
  const row = object(input.result);
  if (input.name === 'paios_scheduled_task') {
    if (Array.isArray(row.tasks)) return result(input, 'succeeded');
    if (row.removed === true && row.task_id) return result(input, 'succeeded', {mutated: true, ref: row.task_id});
    if (row.status === 'queued' && row.occurrence_id) return result(input, 'accepted', {mutated: true, ref: row.occurrence_id,
      next: {waiting_on: 'external', check_with: input.name}});
    if (row.task && typeof row.task === 'object') return result(input, 'succeeded', {mutated: true, ref: row.task.id});
    return unmapped(input);
  }
  if (input.name === 'paios_reminder') {
    if (Array.isArray(row.reminders)) return result(input, 'succeeded');
    if (row.removed === true && row.reminder_id) return result(input, 'succeeded', {mutated: true, ref: row.reminder_id});
    if (row.reminder && typeof row.reminder === 'object') return result(input, 'succeeded', {mutated: true, ref: row.reminder.id});
    return unmapped(input);
  }
  if (Array.isArray(row.tasks) || Array.isArray(row.items)) return result(input, 'succeeded');
  if (typeof row.cancelled === 'boolean') return result(input, 'succeeded', {mutated: row.cancelled});
  if (row.queue_id) return result(input, 'accepted', {mutated: true, ref: row.queue_id,
    next: {waiting_on: 'external', check_with: input.name}, unknowns: [{about: '任务执行', why: '已入队不等于已执行'}]});
  if (row.amendment_id && row.status === 'processed') return result(input, 'succeeded');
  if (row.amendment_id && row.status === 'missed') return result(input, 'failed', {reason: 'AMENDMENT_MISSED'});
  if (row.delivered_to || row.status === 'delivered') return result(input, 'succeeded', {mutated: true});
  if (['pending', 'queued', 'accepted'].includes(row.status)) return result(input, 'accepted', {next: {waiting_on: 'external', check_with: input.name}});
  return unmapped(input);
}

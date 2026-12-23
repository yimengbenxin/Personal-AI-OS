/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Expose activity journal types and durable work record readers.
 * invariants: Read-only run views prefer work records over legacy files per key and namespace.
 * forbidden: No backfill, cold payload reads in snapshots or third-party runtime imports.
 * entry_usage: WorkRecords.readRunSnapshot(storageRoot) returns a versioned success or diagnostic.
 */
export {WORK_RUN_RECORDS_SCHEMA_VERSION,readRunBinding,readRunTerminal,type RunBindingView,type RunTerminalView,
  type WorkRunRecordsMap,type WorkRunDiagnosticError,type WorkRunRecordsResponseV1} from './work-record.ts';
export type {ActivityJournal, ActivityJournalEvent} from './activity-journal.ts';
export {WorkRecords, readHandoffCompletion, amendmentWorkId, amendmentQueuedReceiptKey, collectAmendmentResetKeys,
  type ChildStopIntentRecord, type AmendmentIntentRecord, type AmendmentReceiptRecord, type AmendmentImportSummary, type WorkKind} from './work-record.ts';

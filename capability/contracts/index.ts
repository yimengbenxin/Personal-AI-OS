/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose shared capability contract schemas and presentation validator/hash exports.
 * invariants: Loads child-export.v1.schema.json relative to import.meta.url and re-exports presentation validation functions and types.
 * forbidden: Do not embed runtime package transport state or mutate loaded JSON schema objects.
 * entry_usage: Imported by capability hosts, integration services, and contract tests consuming child-export and presentation contracts.
 */
import {readFileSync} from 'node:fs';

export const childExportSchema=JSON.parse(readFileSync(new URL('./child-export.v1.schema.json',import.meta.url),'utf8'));
export {createPresentationValidators, presentationSchema, presentationTools, textPlanHash} from './presentation-validate.ts';
export type {PresentationValidators, DesktopTargetBinding} from './presentation-validate.ts';

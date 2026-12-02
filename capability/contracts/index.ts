import {readFileSync} from 'node:fs';

export const childExportSchema=JSON.parse(readFileSync(new URL('./child-export.v1.schema.json',import.meta.url),'utf8'));
export {createPresentationValidators, presentationSchema, presentationTools, textPlanHash} from './presentation-validate.ts';
export type {PresentationValidators, DesktopTargetBinding} from './presentation-validate.ts';

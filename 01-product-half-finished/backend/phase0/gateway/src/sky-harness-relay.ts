import {readFileSync} from 'node:fs';

const manifest=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/sky-harness-tools.v1.json', import.meta.url), 'utf8'));
export const skyHarnessTools=manifest.tools;

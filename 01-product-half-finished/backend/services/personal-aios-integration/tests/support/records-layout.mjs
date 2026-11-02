// Test-only preload: run any suite with the RQ-128 records writer as PosixStorage's default.
//   node --import ./tests/support/records-layout.mjs --test tests/*.test.ts
// Product code is unchanged; every import of src/storage.ts resolves to records-layout-storage.ts, whose PosixStorage
// defaults `layout` to 'records'. An explicit `layout` in a test still wins.
import {register} from 'node:module';
register(new URL('./records-layout-hooks.mjs',import.meta.url));

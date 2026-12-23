import {check} from '../contracts.ts';
import type {PlatformOperation} from '../platform-operation.ts';

export function buildPlatformOperations(...groups: PlatformOperation[][]): ReadonlyMap<string, PlatformOperation> {
  const operations = new Map<string, PlatformOperation>();
  for (const operation of groups.flat()) {
    check(!operations.has(operation.id), 'PLATFORM_OPERATION_DUPLICATE', 500);
    operations.set(operation.id, operation);
  }
  return operations;
}

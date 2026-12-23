import {performance} from 'node:perf_hooks';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const scopes = new WeakMap<TestContext, {defer(fn: () => unknown): void}>();

/** LIFO cleanup stack bound to one TestContext; one t.after runs every deferred step and reports the first error. */
export function scope(t: TestContext): {defer(fn: () => unknown): void} {
  let active = scopes.get(t);
  if (!active) {
    const cleanups: (() => unknown)[] = [];
    t.after(async () => {
      let failed = false;
      let firstError: unknown;
      while (cleanups.length) {
        const fn = cleanups.pop()!;
        try {
          await fn();
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
        }
      }
      if (failed) throw firstError;
    });
    active = {defer(fn: () => unknown): void { cleanups.push(fn); }};
    scopes.set(t, active);
  }
  return active;
}

// Hang detection for asynchronous fixture conditions (no numeric progress when done is passed, else total wait), not a product latency budget.
export const TEST_HANG_TIMEOUT_MS = 300_000;
export function waitForCondition(predicate: () => boolean | Promise<boolean>): Promise<void>;
export function waitForCondition<T>(read: () => T | Promise<T>, done: BooleanConstructor): Promise<NonNullable<T>>;
export function waitForCondition<T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T>;
export async function waitForCondition<T>(read: () => T | Promise<T>, done?: (value: T) => boolean): Promise<void | T> {
  let deadline = performance.now() + TEST_HANG_TIMEOUT_MS, last: number | undefined;
  while (true) {
    const value = await read();
    if (done ? done(value) : value) return done ? value : undefined;
    if (done && done !== Boolean && typeof value === 'number') {
      if (last !== undefined && !Object.is(value, last)) deadline = performance.now() + TEST_HANG_TIMEOUT_MS;
      last = value;
    }
    if (performance.now() >= deadline) throw new Error('TEST_CONDITION_HANG_TIMEOUT');
    await delay(5);
  }
}

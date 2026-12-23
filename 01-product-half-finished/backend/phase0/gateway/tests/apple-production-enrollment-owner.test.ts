import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { assertAppleEnrollmentOwnerProtectedPath } from '../src/apple-production-enrollment-owner.ts';

test('Windows owner ACL probe accepts only a protected single-owner regular file', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows ACL integration test');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'apple-acl-real-'));
  const protectedPath = join(root, 'protected.json');
  const inheritedPath = join(root, 'inherited.json');
  const wrongRulePath = join(root, 'wrong-rule.json');
  const reparsePath = join(root, 'reparse.json');
  const username = process.env.USERNAME;
  const domain = process.env.USERDOMAIN;
  assert.equal(typeof username, 'string');
  assert.equal(typeof domain, 'string');
  const principal = `${domain}\\${username}`;
  try {
    writeFileSync(protectedPath, '{}\n', { mode: 0o600 });
    execFileSync('icacls.exe', [
      protectedPath, '/inheritance:r', '/grant:r', `${principal}:F`,
    ], { stdio: 'ignore', windowsHide: true });
    assertAppleEnrollmentOwnerProtectedPath(protectedPath);

    writeFileSync(inheritedPath, '{}\n');
    assert.throws(
      () => assertAppleEnrollmentOwnerProtectedPath(inheritedPath),
      /APPLE_ENROLLMENT_OWNER_ACL_INVALID/u,
    );

    writeFileSync(wrongRulePath, '{}\n', { mode: 0o600 });
    execFileSync('icacls.exe', [
      wrongRulePath, '/inheritance:r', '/grant:r', `${principal}:F`,
      '/grant', '*S-1-5-32-545:R',
    ], { stdio: 'ignore', windowsHide: true });
    assert.throws(
      () => assertAppleEnrollmentOwnerProtectedPath(wrongRulePath),
      /APPLE_ENROLLMENT_OWNER_ACL_INVALID/u,
    );

    try {
      symlinkSync(protectedPath, reparsePath, 'file');
    } catch {
      t.skip('Windows symlink privilege unavailable');
      return;
    }
    assert.throws(
      () => assertAppleEnrollmentOwnerProtectedPath(reparsePath),
      /APPLE_ENROLLMENT_OWNER_FILE_INVALID/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

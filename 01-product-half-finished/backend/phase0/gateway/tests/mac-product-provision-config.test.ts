import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCT_RESOURCE_KEYS, PRODUCT_RESOURCE_OPTIONAL_KEYS } from '../src/product-resource-keys.ts';

const tool = fileURLToPath(new URL('../tools/mac-product-provision.ts', import.meta.url));

test('config keeps every resource the entrypoint reads (errands, Bark) and drops only retired ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mac-provision-'));
  const resources: Record<string, unknown> = Object.fromEntries(PRODUCT_RESOURCE_KEYS.map(key => [key, `/srv/${key}`]));
  for (const key of PRODUCT_RESOURCE_OPTIONAL_KEYS) resources[key] = `/srv/${key}`;
  resources.t03_authority_file = '/srv/retired';
  await writeFile(join(root, 'mac-product.json'), JSON.stringify({port: 8787, product_resources: resources}), {mode: 0o600});
  const out = JSON.parse(execFileSync(process.execPath, [tool, 'config', '--root', root], {encoding: 'utf8'}));
  assert.deepEqual(out.removed_resources, ['t03_authority_file']);
  const saved = JSON.parse(await readFile(join(root, 'mac-product.json'), 'utf8')).product_resources;
  for (const key of [...PRODUCT_RESOURCE_KEYS, ...PRODUCT_RESOURCE_OPTIONAL_KEYS]) assert.equal(saved[key], `/srv/${key}`, key);
  assert.equal('t03_authority_file' in saved, false);
});

 test('optional cloud config cleanup preserves raw environment expressions and leaves the legacy default alone', async () => {
  const root=await mkdtemp(join(tmpdir(),'cloud-provision-'));
  const configPath=join(root,'cloud.json'), legacyPath=join(root,'mac-product.json');
  const resources=Object.fromEntries(PRODUCT_RESOURCE_KEYS.map(key=>[key,'${PAIOS_UNSET_TEMPLATE_ROOT}/'+key]));
  const template={port:'${PAIOS_UNSET_PORT}',product_resources:{...resources,public_api_url:'https://${PAIOS_UNSET_HOST}:9443',retired:'drop'}};
  await writeFile(configPath,JSON.stringify(template),{mode:0o600});
  await writeFile(legacyPath,'legacy configuration untouched',{mode:0o600});
  execFileSync(process.execPath,[tool,'config','--root',join(root,'data'),'--config',configPath],{encoding:'utf8'});
  const saved=JSON.parse(await readFile(configPath,'utf8'));
  assert.equal(saved.port,template.port);assert.equal(saved.product_resources.public_api_url,template.product_resources.public_api_url);
  for(const key of PRODUCT_RESOURCE_KEYS) assert.equal(saved.product_resources[key],resources[key]);
  assert.equal('retired' in saved.product_resources,false);
  assert.equal(await readFile(legacyPath,'utf8'),'legacy configuration untouched');
 });

test('migration setup errors retain their original code without becoming core-profile failures',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mac-provision-error-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const result=spawnSync(process.execPath,[tool,'migrate','--root',root],{encoding:'utf8'});
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{status:'failed',phase:'migrations',code:'ENOENT'});
});

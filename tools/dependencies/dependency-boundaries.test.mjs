import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {delimiter, dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {measures} from './graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const graph = join(root, 'tools/dependencies/graph.mjs');
const service = '01-product-half-finished/backend/services/personal-aios-integration';
const client = '01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/YimiDesktop/Sources';

test('repository ownership, citations and dependency boundaries are current', () => {
  const run = spawnSync(process.execPath, [graph, '--check'], {cwd: root, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

function ratchetViolations(limits, current) {
  assert.deepEqual(Object.keys(limits).sort(), Object.keys(current).sort());
  const violations = [];
  for (const [key, value] of Object.entries(current)) {
    const limit = limits[key];
    if (key === 'adapter_legacy_cap_groups') {
      assert.ok(limit && typeof limit === 'object' && !Array.isArray(limit), `Invalid ratchet limit map for ${key}`);
      for (const [group, groupLimit] of Object.entries(limit)) {
        assert.ok(Number.isInteger(groupLimit) && groupLimit > 200,
          `Invalid legacy adapter cap limit for ${group}: must be an integer > 200`);
      }
      const groups = new Set([...Object.keys(limit), ...Object.keys(value)]);
      for (const group of [...groups].sort()) {
        const hasLimit = Object.prototype.hasOwnProperty.call(limit, group);
        const hasValue = Object.prototype.hasOwnProperty.call(value, group);
        if (!hasLimit) violations.push(`RATCHET_EXCEEDED ${key}.${group} ${value[group]} > 200`);
        else if (!hasValue) violations.push(`RATCHET_LOWER ${key}.${group} ${limit[group]} -> <=200 (remove from ${key})`);
        else if (value[group] > limit[group]) violations.push(`RATCHET_EXCEEDED ${key}.${group} ${value[group]} > ${limit[group]}`);
        else if (value[group] < limit[group]) violations.push(`RATCHET_LOWER ${key}.${group} ${limit[group]} -> ${value[group]}`);
      }
      continue;
    }
    assert.ok(Number.isInteger(limit), `Invalid ratchet limit for ${key}`);
    if (value > limit) violations.push(`RATCHET_EXCEEDED ${key} ${value} > ${limit}`);
    if (value < limit) violations.push(`RATCHET_LOWER ${key} ${limit} -> ${value}`);
  }
  return violations;
}

test('structure ratchet matches current measures', () => {
  const limits = JSON.parse(readFileSync(new URL('./ratchet.json', import.meta.url), 'utf8'));
  const current = measures(root);
  assert.equal(current.kernel_python_lines, 5877);
  const violations = ratchetViolations(limits, current);
  if (violations.length) assert.fail(violations.join('\n'));
});

test('an iPhone source shared with the Mac selects the Mac tests', () => {
  const file = '01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Core/AssistantCentralTextWire.swift';
  const fixture = mkdtempSync(join(root, 'tools/dependencies/.fixture-'));
  try {
    execFileSync('git', ['init', '-q', fixture]);
    const run = spawnSync(process.execPath, [graph, 'impact', file], {cwd: root, encoding: 'utf8',
      env: {...process.env, GIT_DIR: join(fixture, '.git'), GIT_WORK_TREE: root}});
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.ok(result.direct_dependents.includes('client-mac'));
    const tests = join(dirname(client), 'Tests');
    const expected = readdirSync(join(root, tests)).filter(name => /\.(swift|py)$/.test(name)).map(name => join(tests, name));
    assert.deepEqual(result.tests.filter(file => file.startsWith(tests + '/')).sort(), expected.sort());
  } finally {
    rmSync(fixture, {recursive: true, force: true});
  }
});

test('graph commands preserve source evidence, impact, history and boundary failures', async t => {
  const fixture = mkdtempSync(join(root, 'tools/dependencies/.fixture-'));
  const require = createRequire(join(root, service, 'package.json'));
  const installed = dirname(dirname(require.resolve('typescript/package.json')));
  const write = (path, content) => {
    const full = join(fixture, path);
    mkdirSync(dirname(full), {recursive: true});
    writeFileSync(full, content);
  };
  const invoke = (...args) => {
    const run = spawnSync(process.execPath, [join(fixture, 'tools/dependencies/graph.mjs'), ...args],
      {cwd: fixture, encoding: 'utf8', env: {...process.env, NODE_PATH: [installed, process.env.NODE_PATH].filter(Boolean).join(delimiter)}});
    assert.notEqual(run.status, null, run.stderr);
    return {status: run.status, data: JSON.parse(run.stdout)};
  };
  const git = (...args) => execFileSync('git', ['-C', fixture, ...args], {
    encoding: 'utf8', env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}
  }).trim();
  try {
    mkdirSync(join(fixture, 'tools/dependencies'), {recursive: true});
    for (const file of ['graph.mjs', 'python-imports.py']) copyFileSync(join(root, 'tools/dependencies', file), join(fixture, 'tools/dependencies', file));
    const loader = 'capability/packages/load.py';
    write(loader, readFileSync(join(root, loader), 'utf8'));
    const modules = [
      {id: 'alpha', role: 'core', paths: ['deploy/cloud/alpha/']},
      {id: 'beta', role: 'core', paths: ['deploy/cloud/beta/']},
      {id: 'gamma', role: 'core', paths: ['deploy/cloud/gamma/*.txt']},
      {id: 'delta', role: 'core', paths: ['deploy/cloud/delta/']},
      {id: 'module-graph', role: 'test', paths: ['tools/dependencies/']},
      {id: 'server', role: 'core', paths: [service + '/src/server.ts', service + '/src/dynamic.py']},
      {id: 'kernel', role: 'core', paths: [service + '/src/kernel/']},
      {id: 'client-mac', role: 'core', paths: [client + '/']},
      {id: 'package-demo', role: 'adapter', cap_group: 'package-demo', paths: ['capability/packages/demo/']},
      {id: 'hermes-plugin', role: 'adapter', cap_group: 'hermes-plugin', paths: ['integrations/hermes/personal_aios/']},
      {id: 'capability-packages', role: 'infra', paths: [loader],
        interface: {entries: [loader], contracts: [], tests: ['tools/dependencies/dependency-boundaries.test.mjs']}}
    ];
    write('tools/dependencies/dependency-boundaries.test.mjs', [
      `spawnSync('python3', ['${loader}']);`,
      `execFileSync('git', ['archive', 'HEAD', '${loader}']);`
    ].join('\n'));
    const specHeader = '// role: core\n// responsibility: fixture entry\n// invariants: none\n// forbidden: none\n// entry_usage: import\n';
    const dependencies = [
      {from: 'gamma', to: 'alpha', how: 'HTTP', ref: 'deploy/cloud/gamma/service.txt:1|alpha'},
      {from: 'delta', to: 'gamma', how: 'MCP', ref: 'deploy/cloud/delta/service.txt:1|gamma'}
    ];
    const config = {modules, dependencies};
    const save = () => write('tools/dependencies/modules.json', JSON.stringify(config));
    const pending = new Set(['alpha', 'beta', 'gamma']);
    const exceptions = (...extra) => write('tools/dependencies/exceptions.json',
      JSON.stringify(['cycle-pair|alpha|beta', ...[...pending].map(id => `pending_interface|${id}`), ...extra]));
    save();
    exceptions();
    write('deploy/cloud/alpha/a.ts', "import '../beta/b.ts'; export const a = 1;\n" + specHeader);
    write('deploy/cloud/beta/b.ts', "import '../alpha/a.ts'; export const b = 1;\n");
    write('deploy/cloud/alpha/client.py', 'from deploy.cloud.beta import provider\n');
    write('deploy/cloud/beta/provider.py', 'value = 1\n');
    write('deploy/cloud/beta/Package.swift', '.target(name: "SharedBeta")\n');
    write('deploy/cloud/alpha/Client.swift', 'import SharedBeta\n');
    write('deploy/cloud/beta/Server.kt', 'package example.beta\n');
    write('deploy/cloud/alpha/Client.kt', 'package example.alpha\nimport example.beta.Server\n');
    write('deploy/cloud/alpha/a.test.mjs', '// alpha test\n');
    write('deploy/cloud/beta/test_beta.py', '# beta test\n');
    write('deploy/cloud/alpha/AlphaTests.swift', '// swift test\n');
    write('deploy/cloud/beta/BetaTest.kt', '// kotlin test\n');
    write('deploy/cloud/gamma/service.txt', 'alpha\n');
    write('deploy/cloud/delta/service.txt', 'gamma\n');
    git('init', '-q');
    await t.test('a symlinked graph path runs the command', () => {
      symlinkSync('tools/dependencies', join(fixture, '.graph-link'));
      const run = spawnSync(process.execPath, [join(fixture, '.graph-link/graph.mjs'), 'impact', 'deploy/cloud/alpha/a.ts'],
        {cwd: fixture, encoding: 'utf8', env: {...process.env, NODE_PATH: installed}});
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout).modules, ['alpha']);
    });
    assert.equal(invoke('--check').status, 0);
    git('add', 'tools/dependencies', 'deploy/cloud');
    const commit = () => git('-c', 'user.name=Graph Test', '-c', 'user.email=graph@example.test',
      'commit', '-q', '-m', 'fixture\n\nPlan-Id: PLAN-0045');
    commit();
    const first = git('rev-parse', 'HEAD');
    write('deploy/cloud/alpha/a.ts', "import '../beta/b.ts'; export const a = 2;\n" + specHeader);
    git('add', 'deploy/cloud/alpha/a.ts');
    commit();
    const last = git('rev-parse', 'HEAD');

    const output = invoke('graph');
    assert.equal(output.status, 0);
    for (const how of ['typescript-import', 'python-import', 'swift-import', 'kotlin-import']) {
      assert.ok(output.data.edges.some(edge => edge.from === 'alpha' && edge.to === 'beta' && edge.how === how), how);
    }
    assert.ok(output.data.edges.some(edge => edge.from === 'delta' && edge.to === 'gamma' && edge.ref === dependencies[1].ref));
    const scripts = output.data.edges.filter(edge => edge.from === 'module-graph' && edge.to === 'capability-packages' &&
      edge.how === 'cli-subprocess' && edge.ref.endsWith('|' + loader));
    assert.deepEqual(scripts.map(edge => edge.ref.split(':')[0]).sort(),
      ['tools/dependencies/dependency-boundaries.test.mjs', 'tools/dependencies/graph.mjs']);
    assert.ok(invoke('impact', loader).data.direct_dependents.includes('module-graph'));
    const affected = invoke('impact', './deploy/cloud/alpha/a.ts').data;
    assert.deepEqual(affected.modules, ['alpha']);
    assert.deepEqual(affected.direct_dependents, ['beta', 'gamma']);
    assert.deepEqual(affected.transitive_dependents, ['delta']);
    assert.ok(affected.tests.includes('deploy/cloud/alpha/a.test.mjs'));
    assert.ok(affected.tests.includes('deploy/cloud/beta/test_beta.py'));
    assert.ok(affected.tests.includes('deploy/cloud/alpha/AlphaTests.swift'));
    assert.ok(affected.tests.includes('deploy/cloud/beta/BetaTest.kt'));
    assert.deepEqual(invoke('impact', service + '/src/server.ts.bak').data.unowned, [service + '/src/server.ts.bak']);
    await t.test('a pinned graph scans the requested checkout', () => {
      const checkout = join(fixture, '.checked');
      for (const [file, content] of [
        ['deploy/cloud/alpha/changed.ts', 'export const changed = 1;\n'],
        ['deploy/cloud/beta/consumer.ts', "import '../alpha/changed.ts';\n"],
        ['deploy/cloud/beta/consumer.test.ts', '// checkout test\n']
      ]) {
        mkdirSync(dirname(join(checkout, file)), {recursive: true});
        writeFileSync(join(checkout, file), content);
      }
      const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
      execFileSync('git', ['init', '-q', checkout], {env});
      execFileSync('git', ['-C', checkout, 'add', 'deploy/cloud'], {env});
      const result = invoke('--root', checkout, 'impact', 'deploy/cloud/alpha/changed.ts').data;
      assert.deepEqual(result.modules, ['alpha']);
      assert.ok(result.direct_dependents.includes('beta'));
      assert.ok(result.tests.includes('deploy/cloud/beta/consumer.test.ts'));
    });
    const history = invoke('stats', first, last).data;
    assert.equal(history.commits, 2);
    assert.equal(history.at_least_2.commits, 1);
    assert.equal(history.at_least_4.commits, 1);
    assert.equal(history.maximum, 5);
    assert.deepEqual(history.cycles, [['alpha', 'beta']]);
    assert.equal(invoke('--check').status, 0);

    await t.test('new cyclic pairs include test imports and report their shortest directed cycle', () => {
      write('deploy/cloud/alpha/a.test.mjs', "import '../delta/d.ts';\n");
      write('deploy/cloud/delta/d.ts', 'export const value = 1;\n');
      let failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.deepEqual(failed.data.unapproved_cycle_pairs.map(item => item.pair), [
        ['alpha', 'delta'], ['alpha', 'gamma'], ['delta', 'gamma']
      ]);
      for (const item of failed.data.unapproved_cycle_pairs) {
        assert.ok(['alpha,delta,gamma,alpha', 'delta,gamma,alpha,delta', 'gamma,alpha,delta,gamma'].includes(item.cycle.join(',')));
      }
      dependencies.push({from: 'delta', to: 'alpha', how: 'HTTP', ref: 'deploy/cloud/delta/service.txt:1|gamma'});
      save();
      failed = invoke('--check');
      assert.deepEqual(failed.data.unapproved_cycle_pairs.find(item => item.id === 'cycle-pair|alpha|delta').cycle,
        ['alpha', 'delta', 'alpha']);
      dependencies.pop();
      save();
      write('deploy/cloud/alpha/a.test.mjs', '// alpha test\n');
      rmSync(join(fixture, 'deploy/cloud/delta/d.ts'));
    });
    await t.test('stale cyclic pair exceptions must be removed', () => {
      exceptions('cycle-pair|alpha|gamma # existing cycle');
      const failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.deepEqual(failed.data.stale_cycle_pairs, [{id: 'cycle-pair|alpha|gamma', pair: ['alpha', 'gamma'], action: 'Delete from exceptions.json'}]);
      assert.deepEqual(failed.data.unapproved_cycle_pairs, []);
      exceptions();
    });

    await t.test('new referenced modules require interfaces and pending exceptions expire', () => {
      modules.push({id: 'new-module', role: 'core', paths: ['deploy/cloud/new-module/']});
      write('deploy/cloud/new-module/entry.ts', 'export const value = 1;\n' + specHeader);
      write('deploy/cloud/alpha/a.test.mjs', "import '../new-module/entry.ts';\n");
      const testSources = ['alpha_test.py', 'alpha.spec.ts', 'alpha.spec.js', 'AlphaTests.swift', 'AlphaTest.kt']
        .map(file => `deploy/cloud/alpha/${file}`);
      for (const file of testSources) {
        write(file, file.endsWith('.py') ? '# value\n' : '// value\n');
        dependencies.push({from: 'alpha', to: 'new-module', how: 'test contract', ref: `${file}:1|value`});
      }
      save();
      assert.equal(invoke('--check').status, 0);
      write('deploy/cloud/alpha/consumer.ts', "import '../new-module/entry.ts';\n");
      let failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.deepEqual(failed.data.missing_interfaces, [{id: 'pending_interface|new-module',
        module: 'new-module', code: 'MODULE_INTERFACE_MISSING'}]);
      exceptions('pending_interface|new-module # existing dependency');
      assert.equal(invoke('--check').status, 0);
      rmSync(join(fixture, 'deploy/cloud/alpha/consumer.ts'));
      failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.deepEqual(failed.data.stale_pending_interfaces, [{id: 'pending_interface|new-module',
        module: 'new-module', action: 'Delete from exceptions.json'}]);
      write('deploy/cloud/alpha/consumer.ts', "import '../new-module/entry.ts';\n");
      modules.at(-1).interface = {entries: ['deploy/cloud/new-module/entry.ts'], contracts: [],
        tests: ['deploy/cloud/alpha/a.test.mjs'], inputs: 'input', outputs: 'output', errors: 'error'};
      save();
      assert.deepEqual(invoke('--check').data.stale_pending_interfaces, failed.data.stale_pending_interfaces);
      exceptions();
      assert.equal(invoke('--check').status, 0);
      modules.pop();
      dependencies.splice(-testSources.length);
      for (const file of testSources) rmSync(join(fixture, file));
      save();
      rmSync(join(fixture, 'deploy/cloud/alpha/consumer.ts'));
      rmSync(join(fixture, 'deploy/cloud/new-module'), {recursive: true});
      write('deploy/cloud/alpha/a.test.mjs', '// alpha test\n');
    });

    await t.test('impact uses changed files and guarded interfaces', () => {
      pending.delete('alpha');
      exceptions();
      modules[0].interface = {entries: ['deploy/cloud/alpha/a.ts'], contracts: [], tests: ['deploy/cloud/alpha/a.test.mjs'],
        inputs: 'input', outputs: 'output', errors: 'error'};
      modules[2].paths.push('deploy/cloud/gamma/*.ts');
      save();
      write('deploy/cloud/alpha/internal.ts', 'export const value = 1;\n');
      write('deploy/cloud/gamma/gamma.test.ts', '// gamma test\n');
      let result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.direct_dependents, ['gamma']);
      assert.ok(result.guarded_dependents.beta);
      assert.ok(result.tests.includes('deploy/cloud/alpha/a.test.mjs'));
      write('deploy/cloud/beta/tests/probe.ts', "import '../../alpha/internal.ts';\n");
      write('deploy/cloud/beta/tests/caller.test.ts', "new URL('./probe.ts', import.meta.url);\n");
      write('deploy/cloud/beta/tests/path-caller.test.ts', "import test from 'node:test'; import {join} from 'node:path'; import {fileURLToPath} from 'node:url'; test('probe', () => { const root = fileURLToPath(new URL('../..', import.meta.url)); join(root, 'beta/tests/probe.ts'); });\n");
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual({dependents: result.direct_dependents, tests: result.tests.filter(file => file.startsWith('deploy/cloud/beta/'))},
        {dependents: ['gamma'], tests: ['deploy/cloud/beta/tests/caller.test.ts', 'deploy/cloud/beta/tests/path-caller.test.ts', 'deploy/cloud/beta/tests/probe.ts']});
      rmSync(join(fixture, 'deploy/cloud/beta/tests'), {recursive: true});
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts', 'deploy/cloud/alpha/a.ts').data;
      assert.deepEqual(result.direct_dependents, ['beta', 'gamma']);
      assert.deepEqual(result.transitive_dependents, ['delta']);
      assert.ok(result.dependency_interfaces_touched.delta.includes('alpha'));

      write('deploy/cloud/alpha/proxy.ts', "import './internal.ts';\n");
      write('deploy/cloud/gamma/consumer.ts', "import '../alpha/proxy.ts';\n");
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.direct_dependents, ['gamma']);
      assert.deepEqual(result.transitive_dependents, ['delta']);
      assert.ok(result.reasons.gamma.some(reason => reason.includes('imports affected internal file')));
      rmSync(join(fixture, 'deploy/cloud/alpha/proxy.ts'));
      write('deploy/cloud/gamma/consumer.ts', "import '../alpha/internal.ts';\n");
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.direct_dependents, ['gamma']);
      assert.deepEqual(result.transitive_dependents, ['delta']);
      assert.ok(result.tests.includes('deploy/cloud/gamma/gamma.test.ts'));
      assert.ok(result.reasons.gamma.some(reason => reason.includes('imports changed internal file')));
      write('deploy/cloud/gamma/gamma.test.ts', "import '../alpha/internal.ts';\n");
      let failed = invoke('--check');
      assert.equal(failed.status, 1);
      const bypass = failed.data.unapproved_interface_bypasses.find(item => item.source === 'deploy/cloud/gamma/consumer.ts');
      assert.deepEqual(failed.data.unapproved_interface_bypasses.map(item => item.source), ['deploy/cloud/gamma/consumer.ts']);
      exceptions(bypass.id);
      assert.equal(invoke('--check').status, 0);
      pending.delete('gamma');
      exceptions(bypass.id);
      modules[2].interface = {entries: ['deploy/cloud/gamma/consumer.ts'], contracts: [], tests: ['deploy/cloud/gamma/gamma.test.ts'],
        inputs: 'input', outputs: 'output', errors: 'error'};
      save();
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.direct_dependents, ['gamma']);
      assert.deepEqual(result.transitive_dependents, []);
      delete modules[2].interface;
      pending.add('gamma');
      exceptions(bypass.id);
      save();
      rmSync(join(fixture, 'deploy/cloud/gamma/consumer.ts'));
      failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.deepEqual(failed.data.stale_interface_bypasses, [bypass.id]);
      exceptions();

      dependencies.push({from: 'client-mac', to: 'alpha', how: 'HTTP', ref: 'deploy/cloud/alpha/internal.ts:1|export'});
      save();
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.ok(result.direct_dependents.includes('client-mac'));
      assert.ok(result.reasons['client-mac'].some(reason => reason.includes('citation changed')));
      dependencies.pop();
      save();
      dependencies.push({from: 'client-mac', to: 'alpha', how: 'HTTP', ref: 'deploy/cloud/alpha/a.ts:1|import'});
      save();
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.ok(!result.direct_dependents.includes('client-mac'));
      dependencies.pop();
      save();

      const firstContract = 'deploy/cloud/alpha/first.ts', secondContract = 'deploy/cloud/alpha/second.ts';
      modules[0].interface.contracts = [firstContract, secondContract];
      modules[0].interface.entries.push('deploy/cloud/alpha/plain.ts');
      write(firstContract, 'export const first = 1;\n');
      write(secondContract, 'export const second = 1;\n');
      write('deploy/cloud/alpha/barrel.ts', "export * from './first.ts';\n");
      write('deploy/cloud/alpha/a.ts', "export {first as outward} from './barrel.ts'; export {second} from './second.ts';\n");
      write('deploy/cloud/alpha/plain.ts', "import {first} from './first.ts'; export const firstEntry = () => first;\n");
      write('deploy/cloud/beta/b.ts', "import {outward} from '../alpha/a.ts';\n");
      write('deploy/cloud/gamma/consumer.ts', "import {second} from '../alpha/a.ts';\n");
      write('deploy/cloud/delta/consumer.ts', "import {firstEntry} from '../alpha/plain.ts';\n");
      write('deploy/cloud/gamma/contract.test.ts', "import {outward} from '../alpha/a.ts';\n");
      write('deploy/cloud/delta/d.test.ts', '// delta test\n');
      modules[1].interface = {entries: ['deploy/cloud/beta/b.ts'], contracts: [], tests: ['deploy/cloud/beta/test_beta.py']};
      modules[3].interface = {entries: ['deploy/cloud/delta/consumer.ts'], contracts: [], tests: ['deploy/cloud/delta/d.test.ts']};
      write(client + '/client.test.ts', '// client test\n');
      write(client + '/consumer.ts', `import {first} from '${relative(client, firstContract)}';\n`);
      dependencies.push({from: 'client-mac', to: 'alpha', how: 'HTTP', ref: firstContract + ':1|export'},
        {from: 'gamma', to: 'alpha', how: 'HTTP', ref: secondContract + ':1|export'});
      save();
      result = invoke('impact', firstContract).data;
      const plugin = 'integrations/hermes/personal_aios';
      modules[9].interface = {entries: [plugin + '/__init__.py'], contracts: [plugin + '/first.py', plugin + '/second.py'], tests: ['deploy/cloud/alpha/a.test.mjs']};
      modules[2].paths.push('deploy/cloud/gamma/*.py');
      write(plugin + '/first.py', 'value = 1\n');
      write(plugin + '/second.py', 'value = 2\n');
      write(plugin + '/__init__.py', 'from . import first, second\ndef first_handler(): return first.value\ndef second_handler(): return second.value\n');
      write('deploy/cloud/beta/consumer.py', 'from personal_aios import first_handler\n');
      write('deploy/cloud/gamma/consumer.py', 'from personal_aios import second_handler\n');
      save();
      const pythonResult = invoke('impact', plugin + '/first.py').data;
      const testPaths = ['deploy/cloud/alpha/a.test.mjs', 'deploy/cloud/beta/test_beta.py',
        'deploy/cloud/gamma/gamma.test.ts', 'deploy/cloud/gamma/contract.test.ts', 'deploy/cloud/delta/d.test.ts', client + '/client.test.ts'];
      assert.deepEqual({direct: result.direct_dependents, indirect: result.transitive_dependents, tests: testPaths.filter(file => result.tests.includes(file)),
        citations: result.reasons['client-mac'], python: pythonResult.direct_dependents},
        {direct: ['beta', 'client-mac', 'delta'], indirect: [], tests: testPaths.filter(file => !file.endsWith('/gamma.test.ts')),
          citations: [`declared dependency citation changed: ${firstContract}`, `imports changed contract: ${firstContract}`], python: ['beta']});
      dependencies.splice(-2);
      modules[0].interface.contracts = [];
      modules[0].interface.entries.pop();
      delete modules[9].interface;
      modules[2].paths.pop();
      delete modules[1].interface;
      delete modules[3].interface;
      save();
      for (const file of [firstContract, secondContract, 'deploy/cloud/alpha/barrel.ts', 'deploy/cloud/alpha/plain.ts', 'deploy/cloud/gamma/consumer.ts',
        'deploy/cloud/delta/consumer.ts', 'deploy/cloud/gamma/contract.test.ts', 'deploy/cloud/delta/d.test.ts', client + '/client.test.ts', client + '/consumer.ts',
        plugin + '/first.py', plugin + '/second.py', plugin + '/__init__.py', 'deploy/cloud/beta/consumer.py', 'deploy/cloud/gamma/consumer.py']) rmSync(join(fixture, file));
      write('deploy/cloud/alpha/a.ts', "import '../beta/b.ts'; export const a = 1;\n" + specHeader);
      write('deploy/cloud/beta/b.ts', "import '../alpha/a.ts'; export const b = 1;\n");

      rmSync(join(fixture, 'deploy/cloud/alpha/internal.ts'));
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.direct_dependents, ['beta', 'gamma']);
      assert.deepEqual(result.transitive_dependents, ['delta']);
      modules[0].interface.tests = ['deploy/cloud/alpha/missing.test.ts'];
      save();
      failed = invoke('--check');
      assert.equal(failed.status, 1);
      assert.ok(failed.data.invalid_interfaces.some(item => item.file.endsWith('missing.test.ts')));
      write('deploy/cloud/alpha/internal.ts', 'export const value = 1;\n');
      result = invoke('impact', 'deploy/cloud/alpha/internal.ts').data;
      assert.deepEqual(result.transitive_dependents, ['delta']);
      rmSync(join(fixture, 'deploy/cloud/alpha/internal.ts'));
      modules[0].interface.tests = ['deploy/cloud/beta/test_beta.py'];
      save();
      assert.equal(invoke('--check').status, 0);
      result = invoke('impact', 'deploy/cloud/beta/test_beta.py').data;
      assert.deepEqual(result.interface_changes, {});
      assert.deepEqual(result.tests, ['deploy/cloud/beta/test_beta.py']);
      assert.deepEqual(result.direct_dependents, []);
      modules[0].interface.tests = ['deploy/cloud/alpha/a.test.mjs'];
      save();
      write('deploy/cloud/gamma/gamma.test.ts', "import '../alpha/a.test.mjs';\n");
      result = invoke('impact', 'deploy/cloud/alpha/a.test.mjs').data;
      assert.deepEqual(result.tests, ['deploy/cloud/alpha/a.test.mjs', 'deploy/cloud/gamma/gamma.test.ts']);
      assert.deepEqual(result.interface_changes, {});
      assert.deepEqual(result.direct_dependents, []);
      assert.deepEqual(result.transitive_dependents, []);
      delete modules[0].interface;
      pending.add('alpha');
      pending.delete('beta');
      exceptions();
      modules[2].paths.pop();
      modules[1].interface = {entries: ['deploy/cloud/beta/b.ts'], contracts: [], tests: ['deploy/cloud/beta/test_beta.py'],
        inputs: 'input', outputs: 'output', errors: 'error'};
      save();
      write(client + '/Client.swift', 'import SharedBeta\n');
      result = invoke('impact', 'deploy/cloud/beta/provider.py').data;
      assert.ok(result.direct_dependents.includes('client-mac'));
      delete modules[1].interface;
      pending.add('beta');
      exceptions();
      save();
      result = invoke('impact', 'deploy/cloud/beta/provider.py').data;
      assert.ok(result.dependency_interfaces_unknown.alpha.includes('beta'));
      rmSync(join(fixture, client + '/Client.swift'));
      rmSync(join(fixture, 'deploy/cloud/gamma/gamma.test.ts'));
    });

    await t.test('a partially guarded interface keeps unguarded paths and their dependents in impact', () => {
      const view = 'deploy/cloud/alpha/view.ts', internal = 'deploy/cloud/alpha/internal.ts';
      write(view, 'export const view = 1;\n');
      write(internal, 'export const value = 1;\n');
      modules[0].interface = {entries: ['deploy/cloud/alpha/a.ts'], contracts: [], tests: ['deploy/cloud/alpha/a.test.mjs'],
        pending: {[view]: 'No offline view guard'}};
      save();
      assert.equal(invoke('--check').status, 0);
      const guarded = invoke('impact', internal).data;
      assert.ok(guarded.tests.includes('deploy/cloud/alpha/a.test.mjs'));
      assert.ok(!guarded.direct_dependents.includes('beta'));
      const unguarded = invoke('impact', view).data;
      assert.ok(unguarded.direct_dependents.includes('beta'));
      assert.ok(unguarded.transitive_dependents.includes('delta'));
      assert.ok(unguarded.dependency_interfaces_unknown.delta.includes('alpha'));
      assert.ok(invoke('impact', internal, view).data.direct_dependents.includes('beta'));
      pending.delete('alpha');
      exceptions();
      assert.ok(invoke('--check').data.missing_interfaces.some(item => item.module === 'alpha'));
      pending.add('alpha');
      exceptions();
      modules[0].interface.pending = {'deploy/cloud/beta/b.ts': 'No offline view guard'};
      save();
      assert.ok(invoke('--check').data.invalid_interfaces.some(item => item.id === 'alpha'));
      modules[0].interface.pending = {[view]: 'No offline view guard'};
      const betaView = 'deploy/cloud/beta/view.ts', betaConsumer = 'deploy/cloud/beta/consumer.ts';
      write(betaView, 'export const view = 1;\n');
      write(betaConsumer, "import '../alpha/internal.ts';\n");
      write(client + '/Client.swift', 'import SharedBeta\n');
      write(client + '/client.test.ts', '// client test\n');
      modules[1].interface = {entries: ['deploy/cloud/beta/b.ts'], contracts: [], tests: ['deploy/cloud/beta/test_beta.py'],
        pending: {[betaView]: 'No offline view guard'}};
      save();
      assert.ok(invoke('impact', internal).data.tests.includes(client + '/client.test.ts'));
      delete modules[1].interface;
      for (const file of [betaView, betaConsumer, client + '/Client.swift', client + '/client.test.ts']) rmSync(join(fixture, file));
      delete modules[0].interface;
      save();
      rmSync(join(fixture, view));
      rmSync(join(fixture, internal));
    });

    await t.test('adapter role/cap_group 200-line cap and legacy over-200 ratchet', () => {
      const codeLines = n => Array.from({length: n}, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';

      // Invalid role and missing cap_group on adapter are rejected
      modules.push({id: 'bad-role', role: 'invalid', paths: ['deploy/cloud/bad-role/']});
      modules.push({id: 'bad-adapter', role: 'adapter', paths: ['deploy/cloud/bad-adapter/']});
      save();
      let res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.invalid_roles, [
        {id: 'bad-role', role: 'invalid', code: 'INVALID_MODULE_ROLE'},
        {id: 'bad-adapter', role: 'adapter', cap_group: null, code: 'ADAPTER_CAP_GROUP_MISSING'}
      ]);
      modules.splice(-2);
      save();

      // Case 1: new adapter cap_group > 200 non-empty production code lines blocked (ADAPTER_CAP_EXCEEDED)
      modules.push(
        {id: 'fresh-adapter-a', role: 'adapter', cap_group: 'fresh-adapter', paths: ['deploy/cloud/fresh-adapter-a/']},
        {id: 'fresh-adapter-b', role: 'adapter', cap_group: 'fresh-adapter', paths: ['deploy/cloud/fresh-adapter-b/']}
      );
      save();
      write('deploy/cloud/fresh-adapter-a/a.ts', '\n// comment\n/* block\n   comment */\n' + codeLines(120) + '\n   \n');
      write('deploy/cloud/fresh-adapter-a/a.test.ts', codeLines(50));
      write('deploy/cloud/fresh-adapter-b/b.ts', codeLines(80));
      assert.equal(invoke('--check').status, 0);
      write('deploy/cloud/fresh-adapter-b/b.ts', codeLines(81));
      res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.unapproved_adapter_caps, [{
        cap_group: 'fresh-adapter', lines: 201, limit: 200,
        modules: ['fresh-adapter-a', 'fresh-adapter-b'], code: 'ADAPTER_CAP_EXCEEDED'
      }]);
      write('deploy/cloud/fresh-adapter-a/a.ts', 'export const ok = 1;\n');
      write('deploy/cloud/fresh-adapter-b/b.ts', 'export const ok = 1;\n');

      const demo = 'capability/packages/demo/';
      const server = {command: 'python3', args: ['server.py']};
      const extension = {runtime: {server: 'demo'}, provenance: {adapter_modules: []},
        staging: {fake: {command: 'python3', args: ['offline.py']}}};
      const manifest = () => write(demo + 'plugin.json', JSON.stringify({'extensions': {'ai.yimi.capability': extension}}));
      write(demo + 'mcp.json', JSON.stringify({mcpServers: {demo: server}}));
      write(demo + 'server.py', '# adapter\n' + 'work()\n'.repeat(200));
      write(demo + 'offline.py', 'fake()\n');
      manifest();
      assert.equal(invoke('--check').status, 0);
      extension.staging.fake = server;
      manifest();
      res = invoke('--check');
      assert.equal(res.status, 1);
      assert.equal(res.data.error.code, 'STAGING_FAKE_OVERLAPS_PRODUCTION');
      for (const key of ['field', 'cause', 'next_action']) assert.ok(res.data.error[key]);
      extension.staging.fake = {command: 'python3', args: ['offline.py']};
      manifest();

      // Case 2 & 3: legacy over-200 adapter cap_group growth blocked, shrink triggers RATCHET_LOWER, drop <=200 forces removal
      modules.push({id: 'legacy-adapter', role: 'adapter', cap_group: 'legacy-adapter', paths: ['deploy/cloud/legacy-adapter/']});
      save();
      const legacyLimit = {adapter_legacy_cap_groups: {'legacy-adapter': 205}};
      write('deploy/cloud/legacy-adapter/a.ts', codeLines(205));
      write('tools/dependencies/ratchet.json', JSON.stringify(legacyLimit));
      res = invoke('--check');
      assert.equal(res.status, 0);
      assert.deepEqual(res.data.adapter_legacy_cap_groups, {'legacy-adapter': 205});
      assert.deepEqual(ratchetViolations(legacyLimit, {adapter_legacy_cap_groups: res.data.adapter_legacy_cap_groups}), []);

      // +1 line growth -> ADAPTER_LEGACY_INCREASED and RATCHET_EXCEEDED
      write('deploy/cloud/legacy-adapter/a.ts', codeLines(206));
      res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.unapproved_adapter_caps, [{
        cap_group: 'legacy-adapter', lines: 206, limit: 205,
        modules: ['legacy-adapter'], code: 'ADAPTER_LEGACY_INCREASED'
      }]);
      assert.deepEqual(ratchetViolations(legacyLimit, {adapter_legacy_cap_groups: res.data.adapter_legacy_cap_groups}),
        ['RATCHET_EXCEEDED adapter_legacy_cap_groups.legacy-adapter 206 > 205']);

      // Shrink to 203 -> triggers RATCHET_LOWER
      write('deploy/cloud/legacy-adapter/a.ts', codeLines(203));
      res = invoke('--check');
      assert.equal(res.status, 0);
      assert.deepEqual(ratchetViolations(legacyLimit, {adapter_legacy_cap_groups: res.data.adapter_legacy_cap_groups}),
        ['RATCHET_LOWER adapter_legacy_cap_groups.legacy-adapter 205 -> 203']);

      // Drop to 200 -> omitted from legacy map, forces removal, and <=200 limit in ratchet is rejected
      write('deploy/cloud/legacy-adapter/a.ts', codeLines(200));
      res = invoke('--check');
      assert.equal(res.status, 0);
      assert.deepEqual(res.data.adapter_legacy_cap_groups, {});
      assert.deepEqual(ratchetViolations(legacyLimit, {adapter_legacy_cap_groups: res.data.adapter_legacy_cap_groups}),
        ['RATCHET_LOWER adapter_legacy_cap_groups.legacy-adapter 205 -> <=200 (remove from adapter_legacy_cap_groups)']);
      assert.throws(() => ratchetViolations(
        {adapter_legacy_cap_groups: {'legacy-adapter': 200}},
        {adapter_legacy_cap_groups: {}}
      ), /must be an integer > 200/);
      write('tools/dependencies/ratchet.json', JSON.stringify({adapter_legacy_cap_groups: {'legacy-adapter': 200}}));
      res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.unapproved_adapter_caps, [{
        cap_group: 'legacy-adapter', lines: 200, limit: 200,
        modules: ['legacy-adapter'], code: 'ADAPTER_LEGACY_INVALID'
      }]);

      write('deploy/cloud/legacy-adapter/a.ts', 'export const ok = 1;\n');
      write('tools/dependencies/ratchet.json', '{}');
      assert.equal(invoke('--check').status, 0);
    });

    await t.test('entry-level AI_NATIVE_SPEC header check blocks missing and stale pending_ai_spec entries', () => {
      // Case 4: new source entry without 5-field AI spec header blocked; non-source (.md) entry skipped
      modules.push({
        id: 'spec-demo', role: 'core', paths: ['deploy/cloud/spec-demo/'],
        interface: {
          entries: ['deploy/cloud/spec-demo/entry.ts', 'deploy/cloud/spec-demo/README.md'],
          contracts: [], tests: ['deploy/cloud/spec-demo/entry.test.ts'],
          inputs: 'input', outputs: 'output', errors: 'error'
        }
      });
      save();
      write('deploy/cloud/spec-demo/entry.ts', 'export const run = () => 1;\n');
      write('deploy/cloud/spec-demo/README.md', '# Docs without spec header\n');
      write('deploy/cloud/spec-demo/entry.test.ts', '// test\n');
      let res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.missing_ai_specs, [{
        id: 'pending_ai_spec|deploy/cloud/spec-demo/entry.ts',
        module: 'spec-demo',
        file: 'deploy/cloud/spec-demo/entry.ts',
        missing_keys: ['role', 'responsibility', 'invariants', 'forbidden', 'entry_usage'],
        code: 'AI_SPEC_MISSING'
      }]);
      exceptions('pending_ai_spec|deploy/cloud/spec-demo/entry.ts');
      assert.equal(invoke('--check').status, 0);

      // Empty labels or single-line string literal must NOT satisfy the 5-field AI_NATIVE_SPEC header (audit P1-4)
      exceptions();
      write('deploy/cloud/spec-demo/entry.ts', '// role:\n// responsibility:\n// invariants:\n// forbidden:\n// entry_usage:\nexport const run = () => 1;\n');
      assert.equal(invoke('--check').status, 1);
      write('deploy/cloud/spec-demo/entry.ts', "export const s = 'role: responsibility: invariants: forbidden: entry_usage:';\n");
      assert.equal(invoke('--check').status, 1);
      exceptions('pending_ai_spec|deploy/cloud/spec-demo/entry.ts');

      // Case 5: stale pending_ai_spec|<file> blocked once 5-field header is added
      write('deploy/cloud/spec-demo/entry.ts', specHeader + 'export const run = () => 1;\n');
      res = invoke('--check');
      assert.equal(res.status, 1);
      assert.deepEqual(res.data.missing_ai_specs, []);
      assert.deepEqual(res.data.stale_ai_specs, [{
        id: 'pending_ai_spec|deploy/cloud/spec-demo/entry.ts',
        file: 'deploy/cloud/spec-demo/entry.ts',
        action: 'Delete from exceptions.json'
      }]);
      exceptions();
      assert.equal(invoke('--check').status, 0);
    });

    write('deploy/cloud/gamma/service.txt', 'changed\n');
    let failed = invoke('--check');
    assert.equal(failed.status, 1);
    assert.equal(failed.data.invalid_citations.length, 1);
    write('deploy/cloud/gamma/service.txt', 'alpha\n');
    write('deploy/cloud/unowned.txt', 'unowned\n');
    failed = invoke('--check');
    assert.equal(failed.status, 1);
    assert.deepEqual(failed.data.unowned, ['deploy/cloud/unowned.txt']);
    rmSync(join(fixture, 'deploy/cloud/unowned.txt'));
    modules[0].paths.push('deploy/cloud/alpha/a.ts');
    modules.push({id: 'other', role: 'core', paths: ['deploy/cloud/alpha/a.ts']});
    save();
    failed = invoke('--check');
    assert.equal(failed.status, 1);
    assert.equal(failed.data.multiple_owners.length, 1);
    modules.pop();
    modules[0].paths.pop();
    save();

    write(service + '/src/kernel/hermes/runs.ts', 'export const value = 1;\n');
    write(service + '/src/server.ts', "import {value} from './kernel/hermes/runs.ts'; import(target);\n");
    write(service + '/src/dynamic.py', 'import importlib\nimportlib.import_module(target)\n');
    write('integrations/hermes/personal_aios/effects.py', 'value = 1\n');
    write('capability/packages/demo/server.py', 'from integrations.hermes.personal_aios import effects\n');
    const target = relative(join(fixture, client), join(fixture, 'deploy/cloud/beta/b.ts'));
    write(client + '/Client.ts', `import '${target}';\n`);
    write(client + '/Client.swift', 'import SharedBeta\n');
    write(client + '/Client.kt', 'import example.beta.Server\n');
    failed = invoke('--check');
    assert.equal(failed.status, 1);
    assert.ok(failed.data.unapproved.some(item => item.rule === 'hermes-internal'));
    assert.ok(failed.data.unapproved.some(item => item.rule === 'package-platform' && item.source.endsWith('/demo/server.py')));
    for (const file of ['Client.ts', 'Client.swift', 'Client.kt']) {
      assert.ok(failed.data.unapproved.some(item => item.rule === 'client-server' && item.source.endsWith('/' + file)), file);
    }
    assert.ok(failed.data.unresolved_dynamic_imports.some(item => item.endsWith('/src/server.ts:1')));
    assert.ok(failed.data.unresolved_dynamic_imports.some(item => item.endsWith('/src/dynamic.py:2')));

    await t.test('registered app URL schemes create edges from source literals', () => {
      write('deploy/cloud/beta/Info.plist', '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>yimi-desktop</string><string>yimi-phone</string></array></dict></array></dict></plist>');
      write('deploy/cloud/alpha/url.py', 'url = "yimi-desktop://open/chat"\n');
      write('deploy/cloud/alpha/url.ts', 'const url = "yimi-phone://open";\n');
      write('deploy/cloud/alpha/URL.swift', 'if url.scheme == "yimi-phone" {}\n');
      const edges = invoke('graph').data.edges.filter(edge => edge.from === 'alpha' && edge.to === 'beta' && edge.how === 'app-url-scheme');
      assert.deepEqual(edges.map(edge => edge.ref).sort(), [
        'deploy/cloud/alpha/URL.swift:1|yimi-phone://',
        'deploy/cloud/alpha/url.py:1|yimi-desktop://',
        'deploy/cloud/alpha/url.ts:1|yimi-phone://'
      ]);
    });
  } finally {
    rmSync(fixture, {recursive: true, force: true});
  }
});

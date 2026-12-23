/* AI_NATIVE_SPEC
 * role: test
 * responsibility: Compute static multi-language module dependency graphs, changed-file impact/test selection, structure ratchets, and boundary checks (ownership, citations, interfaces, cycles, adapter 200-line cap_group limits, and entry AI_NATIVE_SPEC headers).
 * invariants: modules.json, exceptions.json and ratchet.json govern boundaries. Only adapter caps use countCodeLines,
 * excluding tests and fakes declared by load.py --staging-fakes. Script literals yield automatic cli-subprocess edges.
 * dependency_exceptions excludes pending_ai_spec|* entries. Inspected checkouts remain read-only.
 * forbidden: Do not modify repository files, bypass failed checks, count test files toward adapter caps, or mix pending_ai_spec|* entries into dependency_exceptions.
 * entry_usage: NODE_PATH=<node_modules> node tools/dependencies/graph.mjs [--root <checkout>] graph|impact <files...>|stats <from> <to>|--check; or import {measures, scan, graph, impact, stats, check} from './graph.mjs'.
 */
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, realpathSync, statSync} from 'node:fs';
import {dirname, join, matchesGlob, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const toolRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const root = argv[0] === '--root' && argv[1] ? resolve(argv.splice(0, 2)[1]) : toolRoot;
const configRootFor = base => existsSync(join(base, 'tools/dependencies/modules.json')) ? base : toolRoot;
const configRoot = configRootFor(root);
const ts = createRequire(join(root, '01-product-half-finished/backend/services/personal-aios-integration/package.json'))('typescript');
const config = JSON.parse(readFileSync(join(configRoot, 'tools/dependencies/modules.json'), 'utf8'));
const roots = [
  'capability', 'integrations/hermes', 'integrations/connectors', 'deploy/cloud', 'deploy/pc1-avatar',
  '01-product-half-finished/backend/services', '01-product-half-finished/backend/phase0/gateway',
  '01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native',
  '01-product-half-finished/glasses-android', '01-product-half-finished/rayneo-android', 'tests/hermes', 'tests/e2e-live',
  'tools/dependencies'
];
const excluded = new Set(['node_modules', '__pycache__', 'dist', 'build', 'out', 'vendor', '.build']);
const kernel = '01-product-half-finished/backend/services/personal-aios-integration/src/kernel/';
const integrationTests = '01-product-half-finished/backend/services/personal-aios-integration/tests/';
const harnessSources = new Set([
  'capability/packages/load.py',
  ...['cron-lineage-native.py', 'fixtures/call-intent-probe.py', 'native-run-fixture.py',
    'hermes-progress.test.ts', 'kernel-history.test.ts', 'kernel-support.test.ts',
    'native-producer-lock.test.ts', 'native-run-contract.test.ts'].map(file => integrationTests + file),
  'integrations/connectors/phone_executor/test_effect_consent.py',
  'integrations/connectors/phone_executor/test_payment_plugin.py'
]);
const script = fileURLToPath(new URL('./python-imports.py', import.meta.url));
const VALID_ROLES = new Set(['core', 'adapter', 'infra', 'test']);
const ADAPTER_CAP_LIMIT = 200;
const SOURCE_EXT = /\.(?:ts|tsx|js|mjs|cjs|py|swift|kt|sh|rs|go)$/;
const AI_SPEC_PREFIX = 'pending_ai_spec|';
const AI_SPEC_KEYS = ['role', 'responsibility', 'invariants', 'forbidden', 'entry_usage'];
function missingAiSpecKeys(head) {
  const lines = head.split('\n');
  return AI_SPEC_KEYS.filter(key => {
    const re = new RegExp(`^\\s*(?:#|//|/\\*|\\*+|"""|''')?\\s*${key}\\s*:(.*)$`);
    const idx = lines.findIndex(line => re.test(line));
    if (idx < 0) return true;
    if (lines[idx].match(re)[1].trim().length > 0) return false;
    return !/^(?:(?:#|\/\/|\*+)\s*)?-\s+\S/.test((lines[idx + 1] || '').trim());
  });
}
const slash = p => p.split('\\').join('/');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function filesAt(base, path = '', required = false) {
  let entries;
  try { entries = readdirSync(join(base, path), {withFileTypes: true}); }
  catch (error) { if (error.code === 'ENOENT' && !required) return []; throw error; }
  return entries.sort((a,b) => compare(a.name,b.name)).flatMap(entry => {
    if (excluded.has(entry.name) || (entry.isDirectory() && entry.name.startsWith('.'))) return [];
    const next = join(path, entry.name);
    if (entry.isDirectory()) return filesAt(base, next, required);
    return entry.isFile() ? [slash(next)] : [];
  });
}

function buildOwners(modules) {
  const entries = modules.flatMap(module => module.paths.map(path => {
    const wildcard = path.search(/[?*[]/);
    return {id: module.id, path, prefix: wildcard < 0 ? path : path.slice(0, wildcard),
      score: path.replace(/[?*\[\]]/g, '').length, glob: wildcard >= 0};
  }));
  const cache = new Map();
  const ownersOf = file => {
    let score = -1, result = new Set();
    for (const p of entries) {
      if (p.score < score || !file.startsWith(p.prefix)) continue;
      if (p.glob ? !matchesGlob(file, p.path) : p.path.endsWith('/') ? !file.startsWith(p.path) : file !== p.path) continue;
      if (p.score > score) { score = p.score; result = new Set(); }
      result.add(p.id);
    }
    return [...result].sort(compare);
  };
  const ownerOf = file => {
    if (!cache.has(file)) cache.set(file, ownersOf(file)[0] || null);
    return cache.get(file);
  };
  return {owners: ownersOf, owner: ownerOf};
}
const {owners, owner} = buildOwners(config.modules);
const interfaces = new Map(config.modules.filter(m => m.interface).map(m => [m.id, m.interface]));
const interfaceFiles = value => [...value.entries, ...value.contracts, ...value.tests];
const pendingFiles = id => Object.keys(interfaces.get(id)?.pending || {});
const guarded = (id, base = root) => {
  const value = interfaces.get(id);
  return value && value.tests.length && (value.entries.length || value.contracts.length) &&
    [...value.entries, ...value.contracts].every(file => owner(file) === id) &&
    interfaceFiles(value).every(file => existsSync(join(base, file)) && statSync(join(base, file)).isFile());
};

function typescriptSource(base, file) {
  const source = ts.createSourceFile(file, readFileSync(join(base, file), 'utf8'), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${file}: ${ts.flattenDiagnosticMessageText(source.parseDiagnostics[0].messageText, ' ')}`);
  return source;
}

const typeOnlyExport = node => node.isTypeOnly || node.exportClause && ts.isNamedExports(node.exportClause) &&
  node.exportClause.elements.length > 0 && node.exportClause.elements.every(item => item.isTypeOnly);

function typeOnlyStatement(node) {
  // Inline type specifiers can leave an empty import or re-export that evaluates the target module.
  if (ts.isImportDeclaration(node)) return node.importClause?.isTypeOnly;
  if (ts.isExportDeclaration(node)) return node.isTypeOnly || !node.moduleSpecifier && typeOnlyExport(node);
  if (ts.isImportEqualsDeclaration(node)) return node.isTypeOnly;
  return ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEmptyStatement(node);
}

function typescriptImports(base, file, testReferences, schemes, valuesOnly = false) {
  const source = typescriptSource(base, file);
  const usedImports = new Set();
  if (valuesOnly) {
    const options = {noLib: true, noResolve: true};
    const checker = ts.createProgram([source.fileName], options, {
      ...ts.createCompilerHost(options), getSourceFile: name => name === source.fileName ? source : undefined
    }).getTypeChecker();
    function visitValue(node) {
      if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isPartOfTypeNode(node)) return;
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        let symbol;
        if (ts.isExportSpecifier(parent)) {
          const declaration = parent.parent.parent;
          if (!declaration.moduleSpecifier && !declaration.isTypeOnly && !parent.isTypeOnly)
            symbol = checker.getExportSpecifierLocalTargetSymbol(parent);
        } else if (ts.isShorthandPropertyAssignment(parent) || ts.isExportAssignment(parent) ||
            ts.isExpressionNode(node) && !ts.isDeclarationName(node) && (!ts.isIdentifierName(node) || parent.tagName === node)) {
          symbol = checker.resolveName(node.text, node, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
        }
        const binding = symbol?.declarations?.[0];
        if (binding && !binding.isTypeOnly && (ts.isImportClause(binding) || ts.isImportSpecifier(binding) ||
            ts.isNamespaceImport(binding) || ts.isImportEqualsDeclaration(binding)))
          usedImports.add(ts.findAncestor(binding, item => ts.isImportDeclaration(item) || ts.isImportEqualsDeclaration(item)));
      }
      ts.forEachChild(node, visitValue);
    }
    visitValue(source);
  }
  const found = [], testSource = !valuesOnly && (isTest(file) || isTestFile(file)), testRoots = new Map();
  const localExports = new Map();
  for (const node of source.statements) if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
    for (const item of node.exportClause.elements) {
      const local = (item.propertyName || item.name).text;
      if (!localExports.has(local)) localExports.set(local, []);
      localExports.get(local).push(item.name.text);
    }
  }
  if (testSource) {
    const names = new Map(), declarations = [], pending = [source];
    while (pending.length) {
      const node = pending.pop();
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
        names.set(node.name.text, (names.get(node.name.text) || 0) + 1);
        if (ts.isVariableDeclaration(node)) declarations.push(node);
      }
      ts.forEachChild(node, child => { pending.push(child); });
    }
    for (const declaration of declarations) {
      const init = declaration.initializer, url = init && ts.isCallExpression(init) && init.arguments[0];
      if (ts.isIdentifier(declaration.name) && names.get(declaration.name.text) === 1 && url &&
          init.expression.getText(source) === 'fileURLToPath' && ts.isNewExpression(url) && url.expression.getText(source) === 'URL' &&
          url.arguments?.[0] && ts.isStringLiteralLike(url.arguments[0]) && url.arguments[1]?.getText(source) === 'import.meta.url')
        testRoots.set(declaration.name.text, resolve(dirname(join(base, file)), url.arguments[0].text));
    }
  }
  function visit(node) {
    let literal, reference;
    const url = (testSource || valuesOnly) && ts.isNewExpression(node) && node.expression.getText(source) === 'URL' &&
      node.arguments?.[0] && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[1]?.getText(source) === 'import.meta.url';
    if (url && testSource) reference = resolve(dirname(join(base, file)), node.arguments[0].text);
    else if (testSource && ts.isCallExpression(node) && node.expression.getText(source) === 'join' &&
        node.arguments.length > 1 && ts.isIdentifier(node.arguments[0]) && testRoots.has(node.arguments[0].text) &&
        node.arguments.slice(1).every(ts.isStringLiteralLike))
      reference = resolve(testRoots.get(node.arguments[0].text), ...node.arguments.slice(1).map(arg => arg.text));
    if (reference) {
      const target = slash(relative(base, reference));
      if (!target.startsWith('../') && isTest(target) && existsSync(join(base, target)) && statSync(join(base, target)).isFile())
        testReferences.push({source: file, target});
    }
    if (!valuesOnly && ts.isCallExpression(node) && /(?:^|\.)(?:execFileSync|spawnSync)$/.test(node.expression.getText(source))) {
      const [command, args] = node.arguments;
      // Only the executable or first positional argument can be the script (not e.g. git archive inputs).
      const scriptArg = args && ts.isArrayLiteralExpression(args) &&
        args.elements.find(arg => !ts.isStringLiteralLike(arg) || !arg.text.startsWith('-'));
      for (const arg of [command, scriptArg]) {
        if (!arg || !ts.isStringLiteralLike(arg) || !/\.(?:py|[cm]?[jt]s|sh)$/.test(arg.text)) continue;
        const target = slash(relative(base, resolve(base, arg.text)));
        if (target.startsWith('../') || !statSync(join(base, target), {throwIfNoEntry: false})?.isFile()) continue;
        found.push({source: file, line: source.getLineAndCharacterOfPosition(arg.getStart(source)).line + 1,
          specifier: arg.text, target, how: 'cli-subprocess'});
        break;
      }
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) literal = node.moduleReference.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || !valuesOnly && node.expression.getText(source) === 'require')) {
      literal = node.arguments[0];
      if (literal && ts.isPropertyAccessExpression(literal) && literal.name.text === 'href' && ts.isNewExpression(literal.expression) && literal.expression.expression.getText(source) === 'URL' && literal.expression.arguments?.[1]?.getText(source) === 'import.meta.url') literal = literal.expression.arguments[0];
      if (literal && !ts.isStringLiteralLike(literal)) found.push({source: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, specifier: '<dynamic JS import>', target: null, binding: literal.getText(source), dynamic: true});
    }
    if (valuesOnly) {
      if (url) literal = node.arguments[0];
      else if (ts.isImportDeclaration(node) && node.importClause) {
        const {name, namedBindings, isTypeOnly} = node.importClause;
        const empty = !name && namedBindings && ts.isNamedImports(namedBindings) && !namedBindings.elements.length;
        if (isTypeOnly || !empty && !usedImports.has(node)) literal = undefined;
      } else if (ts.isImportEqualsDeclaration(node) && !usedImports.has(node) || ts.isImportTypeNode(node) ||
          ts.isExportDeclaration(node) && typeOnlyExport(node)) literal = undefined;
    }
    if (literal && ts.isStringLiteralLike(literal)) {
      const specifier = literal.text;
      const binding = ts.isImportDeclaration(node) ? node.importClause?.getText(source) : ts.isExportDeclaration(node) ? node.exportClause?.getText(source) : ts.isImportEqualsDeclaration(node) ? node.name.getText(source) : ts.isImportTypeNode(node) ? node.qualifier?.getText(source) : ts.isCallExpression(node) && ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : undefined;
      let symbols, reexports;
      if (ts.isImportDeclaration(node) && node.importClause) {
        symbols = [];
        if (node.importClause.name) symbols.push(['default', node.importClause.name.text]);
        const names = node.importClause.namedBindings;
        if (names && ts.isNamespaceImport(names)) symbols.push(['*', names.name.text]);
        else if (names) for (const item of names.elements) symbols.push([(item.propertyName || item.name).text, item.name.text]);
        reexports = symbols.flatMap(([name, local]) => (localExports.get(local) || []).map(exported => [name, exported]));
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        symbols = !clause ? [['*', '*']] : ts.isNamespaceExport(clause) ? [['*', clause.name.text]] :
          clause.elements.map(item => [(item.propertyName || item.name).text, item.name.text]);
        reexports = symbols;
      }
      let local;
      if (valuesOnly && url) {
        const address = new URL(specifier, pathToFileURL(join(base, file)));
        if (address.protocol === 'file:' && !address.hostname) local = fileURLToPath(address);
      } else if (valuesOnly && /^\.\.?\//.test(specifier)) local = resolve(base, dirname(file), specifier);
      // Runtime imports can resolve to the executable .mjs alongside a .d.mts declaration.
      const localPath = local && slash(relative(base, local));
      const resolved = localPath && !localPath.startsWith('../') && statSync(local, {throwIfNoEntry: false})?.isFile() ? local : valuesOnly && url ? null :
        ts.resolveModuleName(specifier, join(base, file), {moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext, allowImportingTsExtensions: true}, ts.sys).resolvedModule?.resolvedFileName;
      const path = resolved ? slash(relative(base, resolved)) : null;
      const target = path?.startsWith('../') || path?.includes('/node_modules/') ? null : path;
      found.push({source: file, line: source.getLineAndCharacterOfPosition(literal.getStart(source)).line + 1, specifier, target,
        ...(binding ? {binding: binding.replace(/\s+/g, ' ')} : {}), ...(symbols ? {symbols} : {}), ...(reexports?.length ? {reexports} : {})});
    }
    if (!valuesOnly && !isTest(file) && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || node.kind === ts.SyntaxKind.TemplateHead)) {
      const endpoint = node.text.match(/\/v1\/(?:paios|runs)(?:[/?#]|$)/)?.[0];
      if (endpoint) found.push({source: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, specifier: endpoint, target: null, endpoint: true});
    }
    if (!valuesOnly && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || node.kind === ts.SyntaxKind.TemplateHead)) {
      for (const match of node.text.matchAll(/\b([a-z][a-z0-9+.-]*):\/\//gi)) for (const target of schemes[match[1].toLowerCase()] || [])
        found.push({source: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          specifier: match[0], target, url_scheme: true});
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

function nativeImports(base, files, schemes) {
  const swift = new Map(), kotlin = new Map();
  function register(modules, name, file) {
    if (!modules.has(name)) modules.set(name, new Map());
    modules.get(name).set(owner(file) || file, file);
  }
  for (const file of files.filter(file => file.endsWith('/Package.swift'))) {
    const source = readFileSync(join(base, file), 'utf8');
    for (const match of source.matchAll(/\.(?:target|executableTarget)\(\s*name:\s*"([^"]+)"/g)) register(swift, match[1], file);
  }
  for (const file of files.filter(file => file.endsWith('.kt'))) {
    const source = readFileSync(join(base, file), 'utf8');
    const name = source.match(/^\s*package\s+([\w.]+)/m)?.[1];
    if (name) register(kotlin, name, file);
  }
  const result = [];
  for (const file of files.filter(file => /\.(swift|kt)$/.test(file))) {
    const lines = readFileSync(join(base, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (file.endsWith('.swift')) {
        const literals = [...line.matchAll(/"([^"\\]*)"/g)];
        for (const literal of literals) {
          const scheme = literal[1].match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ||
            (/\.scheme\s*==\s*$/.test(line.slice(0, literal.index)) ? literal[1] : '');
          for (const target of schemes[scheme.toLowerCase()] || [])
            result.push({source: file, line: index + 1, specifier: scheme + '://', target, url_scheme: true});
        }
      }
      const specifier = line.match(/^\s*(?:@\w+\s+)*(?:(?:public|private|internal|fileprivate)\s+)?import\s+(?:(?:class|struct|enum|protocol|func|var|let|typealias)\s+)?([\w.]+)/)?.[1];
      if (!specifier) return;
      const modules = file.endsWith('.swift') ? swift : kotlin;
      const name = [...modules.keys()].filter(key => specifier === key || specifier.startsWith(key + '.')).sort((a,b) => b.length-a.length)[0];
      const targets = modules.get(name);
      result.push({source: file, line: index + 1, specifier, target: targets?.size === 1 ? [...targets.values()][0] : null, module: true});
    });
  }
  return result;
}

function xcodeReferences(base, files) {
  const result = [];
  for (const file of files.filter(file => file.endsWith('.pbxproj'))) {
    const source = readFileSync(join(base, file), 'utf8');
    const headers = [...source.matchAll(/^[ \t]*"?([\dA-Fa-f]{24})"?(?:[ \t]*\/\*.*?\*\/)?[ \t]*=[ \t]*\{/gm)];
    const objects = new Map(), parents = new Map();
    for (let i = 0; i < headers.length; i++) {
      const header = headers[i], body = source.slice(header.index, headers[i + 1]?.index);
      const type = body.match(/"?isa"?\s*=\s*"?(PBXFileReference|PBXGroup|PBXVariantGroup|XCVersionGroup|PBXFileSystemSynchronizedRootGroup)"?\s*;/)?.[1];
      if (!type) continue;
      const path = body.match(/(?:^|[;\n{])\s*"?path"?\s*=\s*(?:"([^"\n]*)"|([^;\s]+))\s*;/);
      const tree = body.match(/"?sourceTree"?\s*=\s*"?([^";\s]+)"?\s*;/)?.[1];
      const children = body.match(/"?children"?\s*=\s*\(([\s\S]*?)\)\s*;/)?.[1] || '';
      objects.set(header[1], {type, path: path?.[1] || path?.[2] || '', tree,
        line: path && source.slice(0, header.index + path.index + path[0].search(/"?path"?\s*=/)).split('\n').length});
      for (const child of children.matchAll(/\b[\dA-Fa-f]{24}\b/g)) parents.set(child[0], header[1]);
    }
    const projectRoot = dirname(dirname(join(base, file)));
    function location(id) {
      const item = objects.get(id);
      if (item.tree === 'SOURCE_ROOT') return resolve(projectRoot, item.path);
      if (item.tree === '<absolute>') return resolve(item.path);
      if (item.tree === '<group>') {
        const parent = parents.has(id) ? location(parents.get(id)) : projectRoot;
        return parent && resolve(parent, item.path);
      }
      return '';
    }
    for (const [id, item] of objects) {
      if (!item.path || !['PBXFileReference', 'PBXFileSystemSynchronizedRootGroup'].includes(item.type)) continue;
      const path = location(id);
      if (!path) continue;
      const target = slash(relative(base, path));
      for (const candidate of files) if (candidate === target || candidate.startsWith(target + '/')) {
        if (owner(file) !== owner(candidate)) result.push({source: file, target: candidate,
          line: item.line, specifier: item.path, xcode: true});
      }
    }
  }
  return result;
}

const isTest = file => /(^|\/)(tests?|fixtures?)(\/|$)|(^|\/)test_[^/]*\.py$|\.test\.[cm]?[jt]sx?$/i.test(file);
const isTestFile = file => /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|[^/]*\.(test|spec)\.[cm]?[jt]sx?)$/i.test(file) ||
  /(?:Tests?\.(swift|kt)$|(^|\/)(tests?|src\/(android)?test)\/.*\.(swift|kt)$)/i.test(file);
const isPlatform = file => /^(01-product-half-finished\/backend\/|integrations\/|deploy\/)/.test(file);
const hermesExternal = spec => /^(?:(?:@[^/]+\/)?hermes(?:[-_.\/]|$)|integrations[./]hermes(?:[./]|$)|personal_aios(?:\.|$)|run_agent(?:\.|$)|gateway\.platforms(?:\.|$)|tools\.(?:computer_use|environments|mcp_tool_schema)(?:\.|$))/.test(spec);

function countCodeLines(text, file) {
  const hashComments = /\.(py|sh)$/.test(file);
  let count = 0, block = false;
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (hashComments) {
      if (line && !line.startsWith('#')) count++;
      continue;
    }
    while (block || line.startsWith('/*')) {
      const end = line.indexOf('*/', block ? 0 : 2);
      block = end < 0;
      if (block) break;
      line = line.slice(end + 2).trimStart();
    }
    if (!block && line && !line.startsWith('//')) count++;
  }
  return count;
}

function adapterCapGroups(base, modulesConfig, scannedFiles = null, ownerOf = owner) {
  const groupByModule = new Map(), groups = new Map();
  for (const module of modulesConfig.modules) {
    if (module.role !== 'adapter' || typeof module.cap_group !== 'string' || !module.cap_group.trim()) continue;
    const group = module.cap_group.trim();
    groupByModule.set(module.id, group);
    if (!groups.has(group)) groups.set(group, {lines: 0, modules: []});
    groups.get(group).modules.push(module.id);
  }
  const fileSet = new Set(scannedFiles || roots.flatMap(path => filesAt(base, path)));
  for (const module of modulesConfig.modules) {
    if (!groupByModule.has(module.id)) continue;
    for (const p of module.paths) {
      if (roots.some(r => p === r || p.startsWith(r + '/'))) continue;
      const wildcard = p.search(/[?*[]/);
      if (wildcard >= 0) {
        const prefix = p.slice(0, wildcard);
        const dir = prefix.endsWith('/') ? prefix.slice(0, -1) : dirname(prefix);
        for (const f of filesAt(base, dir === '.' ? '' : dir)) fileSet.add(f);
      } else if (p.endsWith('/')) {
        for (const f of filesAt(base, p.slice(0, -1))) fileSet.add(f);
      } else if (statSync(join(base, p), {throwIfNoEntry: false})?.isFile()) {
        fileSet.add(slash(p));
      }
    }
  }
  let output;
  try {
    output = execFileSync('python3', ['-I', 'capability/packages/load.py', '--staging-fakes', '--root', resolve(base), '--json'],
      {cwd: toolRoot, encoding: 'utf8'});
  } catch (error) {
    if (error.status !== 1 || !error.stdout) throw error;
    const result = JSON.parse(error.stdout);
    throw Object.assign(new Error(JSON.stringify(result.error)), {result});
  }
  const result = JSON.parse(output);
  if (result.schema_version !== 'paios.capability-staging-fakes.v1' || result.ok !== true || !Array.isArray(result.fakes)) {
    throw new Error('Unexpected load.py --staging-fakes response');
  }
  const fakes = new Set(result.fakes);
  for (const file of fileSet) {
    if (!SOURCE_EXT.test(file) || isTest(file) || isTestFile(file) || fakes.has(file)) continue;
    const modId = ownerOf(file), group = modId && groupByModule.get(modId);
    if (!group) continue;
    groups.get(group).lines += countCodeLines(readFileSync(join(base, file), 'utf8'), file);
  }
  for (const entry of groups.values()) entry.modules.sort(compare);
  return groups;
}

const legacyCapMap = groups => Object.fromEntries(
  [...groups.entries()].filter(([, info]) => info.lines > ADAPTER_CAP_LIMIT)
    .sort(([a], [b]) => compare(a, b))
    .map(([group, info]) => [group, info.lines])
);

/**
 * @param {string} [base] Checkout or public export root.
 * @returns {{runtime_ts_lines: number, hermes_client_lines: number, kernel_patch_added_lines: number,
 *   kernel_python_lines: number, dependency_exceptions: number, unreachable_lines: number,
 *   ai_spec_pending_entries: number, adapter_legacy_cap_groups: Record<string, number>}} Ratchet counts.
 * @throws {Error} A required input cannot be read or parsed.
 */
export function measures(base = root) {
  base = resolve(base);
  const backend = '01-product-half-finished/backend/';
  const gateway = backend + 'phase0/gateway/src/';
  const integration = backend + 'services/personal-aios-integration/src/';
  const hermes = 'integrations/hermes';
  const read = file => readFileSync(join(base, file), 'utf8');
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0;
  const runtime_ts_lines = lines(read(integration + 'runtime.ts'));
  const hermes_client_lines = lines(read(integration + 'hermes-client.ts'));
  let kernel_patch_added_lines = 0, countHunk = false, skipFile = false;
  for (const line of read(hermes + '/personal_aios/native-context.patch').split('\n')) {
    if (line.startsWith('diff --git ')) countHunk = false;
    else if (!countHunk && line.startsWith('+++ ')) skipFile = /^\+\+\+ "?b\/(?:tests|website)\//.test(line);
    else if (line.startsWith('@@')) countHunk = true;
    else if (countHunk && !skipFile && line.startsWith('+')) kernel_patch_added_lines++;
  }
  const kernel_python_lines = filesAt(base, hermes, true)
    .filter(file => file.endsWith('.py') && !/\/(?:test_|staging\/|shared-skills\/)/.test(file))
    .reduce((sum, file) => sum + (read(file).match(/\n/g)?.length ?? 0), 0);
  const exceptions = JSON.parse(read('tools/dependencies/exceptions.json'));
  if (!Array.isArray(exceptions)) throw new TypeError('tools/dependencies/exceptions.json must contain an array');
  const ai_spec_pending_entries = exceptions.filter(
    item => typeof item === 'string' && item.split(' # ', 1)[0].startsWith(AI_SPEC_PREFIX)
  ).length;
  const dependency_exceptions = exceptions.length - ai_spec_pending_entries;

  const serviceSources = [gateway, integration, ...['platform-data', 'realtime-core']
    .map(service => backend + 'services/' + service + '/src/')];
  const cloud = 'deploy/cloud';
  const pending = [gateway + 'rayneo-persistent-production-entrypoint.ts', integration + 'watchdog-main.ts',
    ...readdirSync(join(base, cloud)).filter(file => matchesGlob(file, 'model-settings-*.ts')).map(file => cloud + '/' + file)];
  const reachable = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (reachable.has(file)) continue;
    reachable.add(file);
    for (const {target} of typescriptImports(base, file, [], {}, true)) {
      if (target && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(target) && !/\.d\.[cm]?ts$|(^|\/)node_modules\//.test(target))
        pending.push(target);
    }
  }
  const unreachable_lines = serviceSources.flatMap(path => filesAt(base, path, true))
    .filter(file => /\.(ts|mjs)$/.test(file) && !isTest(file) && !isTestFile(file) &&
      !file.includes('/__tests__/') && !reachable.has(file))
    .reduce((sum, file) => {
      const source = typescriptSource(base, file);
      return source.statements.every(typeOnlyStatement) ? sum : sum + lines(source.text);
    }, 0);
  const cfgDir = configRootFor(base);
  const baseConfig = cfgDir === configRoot ? config : JSON.parse(readFileSync(join(cfgDir, 'tools/dependencies/modules.json'), 'utf8'));
  const baseOwner = baseConfig === config ? owner : buildOwners(baseConfig.modules).owner;
  const adapter_legacy_cap_groups = legacyCapMap(adapterCapGroups(base, baseConfig, null, baseOwner));
  return {runtime_ts_lines, hermes_client_lines, kernel_patch_added_lines, kernel_python_lines,
    dependency_exceptions, unreachable_lines, ai_spec_pending_entries, adapter_legacy_cap_groups};
}

export function scan(base = root) {
  const files = roots.flatMap(path => filesAt(base, path));
  const python = files.filter(file => file.endsWith('.py') || file.endsWith('/Info.plist'));
  const {imports, schemes} = JSON.parse(execFileSync('python3', ['-B', script, base], {input: JSON.stringify(python), maxBuffer: 32 * 1024 * 1024}));
  const testReferences = [];
  for (const file of files.filter(file => /\.(ts|tsx|js|mjs|cjs)$/.test(file))) imports.push(...typescriptImports(base, file, testReferences, schemes));
  imports.push(...nativeImports(base, files, schemes));
  imports.push(...xcodeReferences(base, files));
  const edges = new Map(), findings = [], occurrences = new Map();
  const ownership = files.map(file => ({file, owners: owners(file)}));
  for (const file of files.filter(file => /^capability\/packages\/[^/]+\/plugin\.json$/.test(file))) {
    const from = owner(file), lines = readFileSync(join(base, file), 'utf8').split('\n');
    const line = lines.findIndex(value => value.includes('yimi.capability.v1')) + 1;
    const edge = {from, to: 'capability-core', how: 'capability manifest contract', ref: `${file}:${line}|yimi.capability.v1`};
    edges.set(JSON.stringify(edge), edge);
  }
  for (const item of imports) {
    if (item.target && !item.module && statSync(join(base, item.target)).isDirectory()) item.module = true;
    const from = owner(item.source), to = item.target && !item.target.includes('/node_modules/') && owner(item.target);
    if (item.endpoint && (isTest(item.source) || item.source.startsWith('deploy/'))) continue;
    if (!item.endpoint && from && to && from !== to) {
      const how = item.how ?? (item.url_scheme ? 'app-url-scheme' : item.xcode ? 'xcode-reference' :
        item.source.endsWith('.py') ? 'python-import' : /\.swift$/.test(item.source) ? 'swift-import' :
        /\.kt$/.test(item.source) ? 'kotlin-import' : 'typescript-import');
      const edge = {from, to, how, ref: `${item.source}:${item.line}|${item.ref_token || item.specifier}`};
      edges.set(JSON.stringify(edge), edge);
    }
    const plugin = item.source.startsWith('integrations/hermes/') || item.source.startsWith('tests/hermes/') || harnessSources.has(item.source);
    const capabilityPackage = item.source.startsWith('capability/packages/') && item.source !== 'capability/packages/load.py';
    const external = !item.target || item.target.startsWith('../') || item.target.includes('/node_modules/');
    const hermes = item.target?.startsWith(kernel + 'hermes/') || item.target?.startsWith('integrations/hermes/') || (external && hermesExternal(item.specifier));
    const rules = [];
    if (item.endpoint && !plugin && !item.source.startsWith(kernel)) rules.push('hermes-endpoint');
    if (item.dynamic && !plugin && !isTest(item.source) && !item.source.startsWith('deploy/')) rules.push('dynamic-import-unresolved');
    if (!plugin && !capabilityPackage && !item.source.startsWith(kernel) && hermes) rules.push('hermes-internal');
    if (capabilityPackage && (isPlatform(item.target || '') || (external && hermesExternal(item.specifier)))) rules.push('package-platform');
    if ((from?.startsWith('client-') || from === 'mac-desktopkit') && (isPlatform(item.target || '') || (external && hermesExternal(item.specifier)))) rules.push('client-server');
    for (const rule of rules) {
      const identity = [rule, item.source, item.specifier, item.target || '', item.binding || ''].join('|');
      const count = (occurrences.get(identity) || 0) + 1;
      occurrences.set(identity, count);
      findings.push({...item, rule, id: `${identity}|${count}`});
    }
  }
  return {files, imports, testReferences, owned: ownership.length, edges: [...edges.values()], findings: findings.sort((a,b) => compare(a.id,b.id)),
    unowned: ownership.filter(o => !o.owners.length).map(o => o.file),
    multiple: ownership.filter(o => o.owners.length > 1),
    dynamic: imports.filter(i => i.dynamic).map(i => `${i.source}:${i.line}`)};
}

export function graph(result) {
  const edges = [...result.edges, ...config.dependencies];
  edges.sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  return {edges, unresolved_dynamic_imports: result.dynamic.sort(compare)};
}

export function impact(result, files) {
  files = files.map(file => slash(relative(root, resolve(root, file))));
  const ambiguous = files.filter(file => owners(file).length > 1);
  if (ambiguous.length) throw new Error(`Multiple owners: ${ambiguous.join(', ')}`);
  const allFiles = files;
  const registeredTests = new Set([...interfaces.values()].flatMap(value => value.tests));
  const testFile = file => registeredTests.has(file) || isTest(file) || isTestFile(file);
  const changedTests = new Set(files.filter(testFile));
  files = files.filter(file => !changedTests.has(file));
  const touched = new Set(files.map(owner).filter(Boolean));
  const uncovered = id => !guarded(id) || files.some(file => owner(file) === id && pendingFiles(id).includes(file));
  const changed = new Set(files), direct = new Set(), indirect = new Set(), queue = [], reasons = new Map();
  const edges = graph(result).edges;
  const changedInterfaces = new Map([...interfaces].map(([id, value]) =>
    [id, interfaceFiles(value).filter(file => changed.has(file))]).filter(([, paths]) => paths.length));
  const entryChanges = new Set([...changedInterfaces].filter(([id, paths]) =>
    paths.some(file => interfaces.get(id).entries.includes(file))).map(([id]) => id));
  const roots = new Set([...touched, ...changedInterfaces.keys()]);
  const whole = new Set(), contractDependents = new Map();
  const add = (id, depth, reason) => {
    if (!roots.has(id)) {
      if (depth === 1) { direct.add(id); indirect.delete(id); }
      else if (!direct.has(id)) indirect.add(id);
    }
    if (!reasons.has(id)) reasons.set(id, new Set());
    reasons.get(id).add(reason);
  };
  for (const id of roots) {
    if (entryChanges.has(id) || uncovered(id) || files.some(file => owner(file) === id && !existsSync(join(root, file)))) {
      whole.add(id);
      const reason = entryChanges.has(id) ? `interface changed: ${id}` :
        uncovered(id) ? `no guarded interface: ${id}` : `changed file unavailable: ${id}`;
      queue.push([id, 0, reason]);
    }
  }
  const internal = new Set(files.filter(file => {
    const id = owner(file);
    return id && !uncovered(id) && !whole.has(id) && !interfaceFiles(interfaces.get(id)).includes(file);
  }));
  const selectedTests = new Set(changedTests);
  const supplies = (names, name) => !names || name === '*' || names.has(name) || (name !== 'default' && names.has('*'));
  for (const file of files) {
    const id = owner(file), value = interfaces.get(id);
    if (!value?.contracts.includes(file) || whole.has(id)) continue;
    const exposed = new Map([[file, null]]), pending = [file];
    for (let i = 0; i < pending.length; i++) {
      const target = pending[i], names = exposed.get(target);
      for (const item of result.imports) {
        if (item.target !== target || owner(item.source) !== id || testFile(item.source)) continue;
        if (!item.reexports) {
          if (exposed.get(item.source) !== null) { exposed.set(item.source, null); pending.push(item.source); }
          continue;
        }
        const namesOut = new Set();
        for (const [name, exported] of item.reexports) if (supplies(names, name)) {
          if (exported !== '*') namesOut.add(exported);
          else if (names) {
            for (const name of names) if (name !== 'default' || item.source.endsWith('.py')) namesOut.add(name);
          } else { namesOut.add('*'); if (item.source.endsWith('.py')) namesOut.add('default'); }
        }
        if (!namesOut.size || exposed.get(item.source) === null) continue;
        const previous = exposed.get(item.source) || new Set();
        const before = previous.size;
        for (const name of namesOut) previous.add(name);
        if (previous.size !== before) { exposed.set(item.source, previous); pending.push(item.source); }
      }
    }
    for (const item of result.imports) {
      const from = owner(item.source);
      if (!from || from === id || !exposed.has(item.target) ||
          (item.target !== file && !value.entries.includes(item.target)) ||
          (item.symbols && !item.symbols.some(([name]) => supplies(exposed.get(item.target), name)))) continue;
      if (testFile(item.source)) { selectedTests.add(item.source); continue; }
      add(from, 1, `imports changed contract: ${file}`);
      if (!contractDependents.has(id)) contractDependents.set(id, new Set());
      contractDependents.get(id).add(from);
      if (!guarded(from) || pendingFiles(from).length) queue.push([from, 1, `no guarded interface: ${from}`]);
    }
  }
  const pendingInternal = [...internal];
  for (let i = 0; i < pendingInternal.length; i++) {
    const target = pendingInternal[i], id = owner(target), entry = interfaceFiles(interfaces.get(id));
    for (const item of result.imports) {
      if (!item.target || owner(item.source) !== id || entry.includes(item.source) || internal.has(item.source)) continue;
      if (item.target === target || (item.module && owner(item.target) === id)) {
        if (testFile(item.source)) { selectedTests.add(item.source); continue; }
        internal.add(item.source);
        pendingInternal.push(item.source);
      }
    }
  }
  for (const item of result.imports) {
    const from = owner(item.source), to = item.target && owner(item.target);
    if (!from || !to || from === to || !touched.has(to) || uncovered(to) || whole.has(to)) continue;
    if (!internal.has(item.target) && !(item.module && files.some(file => owner(file) === to))) continue;
    if (testFile(item.source)) { selectedTests.add(item.source); continue; }
    add(from, 1, item.module ? `module import of ${to}` : changed.has(item.target) ?
      `imports changed internal file ${item.target}` : `imports affected internal file ${item.target}`);
    if (!guarded(from) || pendingFiles(from).length) queue.push([from, 1, `no guarded interface: ${from}`]);
  }
  for (const edge of config.dependencies) {
    const file = edge.ref.match(/^(.*):[0-9]+\|/)?.[1];
    const value = interfaces.get(edge.to);
    const unlinked = touched.has(edge.to) && !uncovered(edge.to) && !whole.has(edge.to) &&
      (!changedInterfaces.has(edge.to) || [...internal].some(path => owner(path) === edge.to)) &&
      !(file && owner(file) === edge.to && [...value.entries, ...value.contracts].includes(file));
    if (!changed.has(file) && !unlinked) continue;
    add(edge.from, 1, changed.has(file) ? `declared dependency citation changed: ${file}` :
      `declared dependency without a guarded entry: ${edge.to}`);
    if (changed.has(file) && value?.contracts.includes(file)) {
      if (!contractDependents.has(edge.to)) contractDependents.set(edge.to, new Set());
      contractDependents.get(edge.to).add(edge.from);
    }
    if (!guarded(edge.from) || pendingFiles(edge.from).length) queue.push([edge.from, 1, `no guarded interface: ${edge.from}`]);
  }
  const expanded = new Set();
  while (queue.length) {
    const [target, depth, reason] = queue.shift();
    const cause = JSON.stringify([target, reason]);
    if (expanded.has(cause)) continue;
    expanded.add(cause);
    for (const edge of edges) {
      if (edge.to !== target) continue;
      add(edge.from, depth + 1, reason);
      queue.push([edge.from, depth + 1, reason]);
    }
  }
  const affected = new Set([...roots, ...direct, ...indirect]);
  const protectedDependents = new Map();
  for (const edge of edges) {
    if (!touched.has(edge.to) || uncovered(edge.to) || whole.has(edge.to) || affected.has(edge.from)) continue;
    if (!protectedDependents.has(edge.from)) protectedDependents.set(edge.from, new Set());
    protectedDependents.get(edge.from).add(`interface unchanged, guarded by ${edge.to} interface tests`);
  }
  const dependencyInterfaces = new Map(config.modules.map(m => [m.id, new Set()]));
  const unknownInterfaces = new Map(config.modules.map(m => [m.id, new Set()]));
  for (const [sources, output] of [[changedInterfaces.keys(), dependencyInterfaces], [[...touched].filter(uncovered), unknownInterfaces]]) {
    for (const source of sources) {
      const pending = output === dependencyInterfaces && !whole.has(source) ? [...(contractDependents.get(source) || [])] : [source];
      const seen = new Set([source, ...pending]);
      if (output === dependencyInterfaces && !whole.has(source)) for (const id of pending) output.get(id).add(source);
      while (pending.length) {
        const target = pending.shift();
        for (const edge of edges) if (edge.to === target) {
          if (edge.from !== source) output.get(edge.from).add(source);
          if (!seen.has(edge.from)) { seen.add(edge.from); pending.push(edge.from); }
        }
      }
    }
  }
  const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024}).split('\0').filter(Boolean);
  const tests = new Set(tracked.filter(file => affected.has(owner(file)) && isTestFile(file)));
  for (const id of affected) for (const file of interfaces.get(id)?.tests || []) tests.add(file);
  const testImports = [...result.imports, ...result.testReferences];
  for (const target of selectedTests) for (const item of testImports)
    if (item.target === target && testFile(item.source)) selectedTests.add(item.source);
  for (const file of selectedTests) tests.add(file);
  return {modules: [...new Set(allFiles.map(owner).filter(Boolean))].sort(compare), direct_dependents: [...direct].sort(compare),
    transitive_dependents: [...indirect].sort(compare), tests: [...tests].sort(compare),
    interface_changes: Object.fromEntries(changedInterfaces),
    dependency_interfaces_touched: Object.fromEntries([...dependencyInterfaces].map(([id, values]) => [id, [...values].sort(compare)])),
    dependency_interfaces_unknown: Object.fromEntries([...unknownInterfaces].map(([id, values]) => [id, [...values].sort(compare)])),
    unguarded_modules: [...touched].filter(uncovered).sort(compare),
    reasons: Object.fromEntries([...reasons].map(([id, values]) => [id, [...values].sort(compare)])),
    guarded_dependents: Object.fromEntries([...protectedDependents].map(([id, values]) => [id, [...values].sort(compare)])),
    unowned: allFiles.filter(file => !owner(file))};
}

function cycles(edges) {
  const adjacent = new Map(config.modules.map(m => [m.id, new Set()]));
  for (const edge of edges) adjacent.get(edge.from).add(edge.to);
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), result = [];
  function visit(node) {
    index.set(node, index.size); low.set(node, index.get(node)); stack.push(node); onStack.add(node);
    for (const next of adjacent.get(node)) {
      if (!index.has(next)) { visit(next); low.set(node, Math.min(low.get(node), low.get(next))); }
      else if (onStack.has(next)) low.set(node, Math.min(low.get(node), index.get(next)));
    }
    if (low.get(node) === index.get(node)) {
      const group = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); group.push(member); } while (member !== node);
      if (group.length > 1 || adjacent.get(node).has(node)) result.push(group.sort(compare));
    }
  }
  for (const node of adjacent.keys()) if (!index.has(node)) visit(node);
  return result.sort((a, b) => compare(a[0], b[0]));
}

export function stats(result, from, to) {
  execFileSync('git', ['merge-base', '--is-ancestor', from, to], {cwd: root});
  const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', from], {cwd: root, encoding: 'utf8'}).trim().split(' ');
  const range = parents.length > 1 ? `${parents[1]}..${to}` : to;
  const log = execFileSync('git', ['log', '--format=%x1e%H%x00', '--name-only', '-z',
    '--diff-merges=first-parent', '--no-renames', range], {cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  const counts = log.split('\x1e').filter(Boolean).map(record => {
    const parts = record.split('\0');
    return new Set(parts.slice(2).map((path, i) => owner(i === 0 ? path.replace(/^\n/, '') : path)).filter(Boolean)).size;
  });
  const atLeast2 = counts.filter(n => n >= 2).length, atLeast4 = counts.filter(n => n >= 4).length;
  return {from, to, commits: counts.length, at_least_2: {commits: atLeast2, share: counts.length ? atLeast2 / counts.length : 0},
    at_least_4: {commits: atLeast4, share: counts.length ? atLeast4 / counts.length : 0},
    maximum: Math.max(0, ...counts), cycles: cycles(graph(result).edges)};
}

export function check(result, allowed, base = root) {
  allowed = allowed.map(id => id.split(' # ', 1)[0]);
  const privateTree = existsSync(join(base, 'tools/oss-export/manifest.json'));
  const baseline = new Set(allowed.flatMap(id => id.startsWith('interface-bypass-private|') ?
    privateTree ? [id.replace('interface-bypass-private|', 'interface-bypass|')] : [] : [id]));
  const ids = new Set(config.modules.map(module => module.id));
  const adjacent = new Map([...ids].map(id => [id, new Set()]));
  for (const {from, to} of graph(result).edges) {
    if (ids.has(from) && ids.has(to)) adjacent.get(from).add(to);
  }
  const requiredInterfaces = new Set(graph(result).edges.filter(edge => edge.from !== edge.to &&
    ids.has(edge.from) && ids.has(edge.to) && !isTest(edge.ref.split('|')[0].replace(/:[0-9]+$/, '')) &&
    !isTestFile(edge.ref.split('|')[0].replace(/:[0-9]+$/, ''))).map(edge => edge.to));
  const cyclePairs = new Map();
  for (const [from, targets] of adjacent) for (const to of targets) {
    const previous = new Map([[to, null]]), queue = [to];
    for (let i = 0; i < queue.length && !previous.has(from); i++) {
      for (const next of adjacent.get(queue[i])) {
        if (previous.has(next)) continue;
        previous.set(next, queue[i]);
        queue.push(next);
      }
    }
    if (!previous.has(from)) continue;
    const pair = [from, to].sort(compare), id = ['cycle-pair', ...pair].join('|');
    const path = [];
    for (let node = from; node !== null; node = previous.get(node)) path.push(node);
    const cycle = [from, ...path.reverse()];
    if (!cyclePairs.has(id) || cycle.length < cyclePairs.get(id).cycle.length) cyclePairs.set(id, {id, pair, cycle});
  }
  const invalidDependencies = config.dependencies.filter(edge => !ids.has(edge.from) || !ids.has(edge.to));
  const invalidInterfaces = [...interfaces].flatMap(([id, value]) => interfaceFiles(value)
    .filter(file => !existsSync(join(base, file)) || !statSync(join(base, file)).isFile() ||
      ((value.entries.includes(file) || value.contracts.includes(file)) && owner(file) !== id)).map(file => ({id, file})));
  for (const [id, value] of interfaces) for (const [file, reason] of Object.entries(value.pending || {})) {
    if (typeof reason !== 'string' || !reason.trim() || owner(file) !== id ||
        !existsSync(join(base, file)) || !statSync(join(base, file)).isFile()) invalidInterfaces.push({id, file});
  }
  const pendingInterfaces = new Map([...requiredInterfaces].filter(id => !guarded(id, base) || pendingFiles(id).length)
    .map(module => [`pending_interface|${module}`, {id: `pending_interface|${module}`, module, code: 'MODULE_INTERFACE_MISSING'}]));
  const counts = new Map(), bypasses = new Map();
  for (const item of result.imports) {
    const from = owner(item.source), to = item.target && owner(item.target), value = interfaces.get(to);
    if (!from || !to || from === to || !value || item.module || item.xcode || item.url_scheme || isTest(item.source) || isTestFile(item.source) || [...value.entries, ...value.contracts].includes(item.target)) continue;
    const identity = ['interface-bypass', item.source, item.target, item.specifier, item.binding || ''].join('|');
    const count = (counts.get(identity) || 0) + 1;
    counts.set(identity, count);
    const id = `${identity}|${count}`;
    bypasses.set(id, {id, from, to, source: item.source, target: item.target, line: item.line});
  }
  const invalid = config.dependencies.filter(edge => {
    const match = edge.ref.match(/^(.*):([0-9]+)\|(.+)$/);
    if (!match) return true;
    const location = relative(base, resolve(base, match[1]));
    if (location === '..' || location.startsWith('../')) return true;
    try {
      return !readFileSync(join(base, match[1]), 'utf8').split('\n')[Number(match[2]) - 1]?.includes(match[3]);
    } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  });
  const invalidRoles = [];
  for (const module of config.modules) {
    if (!VALID_ROLES.has(module.role)) {
      invalidRoles.push({id: module.id, role: module.role ?? null, code: 'INVALID_MODULE_ROLE'});
    } else if (module.role === 'adapter' && (typeof module.cap_group !== 'string' || !module.cap_group.trim())) {
      invalidRoles.push({id: module.id, role: module.role, cap_group: module.cap_group ?? null, code: 'ADAPTER_CAP_GROUP_MISSING'});
    }
  }
  const ratchetPath = join(configRootFor(base), 'tools/dependencies/ratchet.json');
  const ratchet = existsSync(ratchetPath) ? JSON.parse(readFileSync(ratchetPath, 'utf8')) : null;
  const legacyCaps = ratchet?.adapter_legacy_cap_groups && typeof ratchet.adapter_legacy_cap_groups === 'object' &&
    !Array.isArray(ratchet.adapter_legacy_cap_groups) ? ratchet.adapter_legacy_cap_groups : {};
  const capGroups = adapterCapGroups(base, config, result.files, owner);
  const unapprovedAdapterCaps = [];
  for (const [cap_group, {lines, modules}] of [...capGroups.entries()].sort(([a], [b]) => compare(a, b))) {
    const hasLegacy = Object.prototype.hasOwnProperty.call(legacyCaps, cap_group);
    const limit = hasLegacy ? legacyCaps[cap_group] : ADAPTER_CAP_LIMIT;
    const invalidLegacy = hasLegacy && (!Number.isInteger(limit) || limit <= ADAPTER_CAP_LIMIT);
    if (invalidLegacy) unapprovedAdapterCaps.push({cap_group, lines, limit, modules, code: lines > ADAPTER_CAP_LIMIT ? 'ADAPTER_CAP_EXCEEDED' : 'ADAPTER_LEGACY_INVALID'});
    else if (lines > limit) unapprovedAdapterCaps.push({cap_group, lines, limit, modules, code: hasLegacy ? 'ADAPTER_LEGACY_INCREASED' : 'ADAPTER_CAP_EXCEEDED'});
  }
  const pendingAiSpecs = new Map();
  for (const [id, value] of interfaces) {
    for (const file of value.entries || []) {
      if (!SOURCE_EXT.test(file) || pendingAiSpecs.has(AI_SPEC_PREFIX + file)) continue;
      const full = join(base, file);
      if (!statSync(full, {throwIfNoEntry: false})?.isFile()) continue;
      const head = readFileSync(full, 'utf8').split('\n').slice(0, 80).join('\n');
      const missing_keys = missingAiSpecKeys(head);
      if (missing_keys.length) {
        const specId = AI_SPEC_PREFIX + file;
        pendingAiSpecs.set(specId, {id: specId, module: id, file, missing_keys, code: 'AI_SPEC_MISSING'});
      }
    }
  }
  return {files: result.owned, scanned_files: result.files.length, unowned: result.unowned, multiple_owners: result.multiple,
    duplicate_modules: ids.size !== config.modules.length,
    invalid_dependencies: invalidDependencies, invalid_citations: invalid, invalid_interfaces: invalidInterfaces,
    invalid_roles: invalidRoles, unapproved_adapter_caps: unapprovedAdapterCaps,
    adapter_legacy_cap_groups: legacyCapMap(capGroups),
    missing_interfaces: [...pendingInterfaces.values()].filter(item => !baseline.has(item.id)).sort((a, b) => compare(a.id, b.id)),
    stale_pending_interfaces: allowed.filter(id => id.startsWith('pending_interface|') && !pendingInterfaces.has(id))
      .map(id => ({id, module: id.slice('pending_interface|'.length), action: 'Delete from exceptions.json'})),
    missing_ai_specs: [...pendingAiSpecs.values()].filter(item => !baseline.has(item.id)).sort((a, b) => compare(a.id, b.id)),
    stale_ai_specs: allowed.filter(id => id.startsWith(AI_SPEC_PREFIX) && !pendingAiSpecs.has(id))
      .map(id => ({id, file: id.slice(AI_SPEC_PREFIX.length), action: 'Delete from exceptions.json'}))
      .sort((a, b) => compare(a.id, b.id)),
    unapproved: result.findings.filter(v => !baseline.has(v.id)).map(({rule, source, line, specifier}) => ({rule, source, line, specifier})),
    unapproved_cycle_pairs: [...cyclePairs.values()].filter(item => !baseline.has(item.id)).sort((a, b) => compare(a.id, b.id)),
    stale_cycle_pairs: allowed.filter(id => id.startsWith('cycle-pair|') && !cyclePairs.has(id)).map(id => ({id, pair: id.split('|').slice(1), action: 'Delete from exceptions.json'})),
    unapproved_interface_bypasses: [...bypasses.values()].filter(item => !baseline.has(item.id)),
    stale_interface_bypasses: [...baseline].filter(id => id.startsWith('interface-bypass|') && !bypasses.has(id)),
    unresolved_dynamic_imports: result.dynamic.sort(compare)};
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = argv;
  if (!['graph', 'impact', 'stats', '--check'].includes(command) ||
      (command === 'impact' && !args.length) || (command === 'stats' && args.length !== 2) ||
      (['graph', '--check'].includes(command) && args.length)) {
    console.error('Usage: node tools/dependencies/graph.mjs [--root <checkout>] graph|impact <files...>|stats <from> <to>|--check');
    process.exitCode = 2;
  } else {
    const result = scan();
    if (command !== '--check' && result.multiple.length) {
      console.error('Multiple module owners:', JSON.stringify(result.multiple));
      process.exitCode = 1;
    } else if (command === 'graph') console.log(JSON.stringify(graph(result), null, 2));
    else if (command === 'impact') console.log(JSON.stringify(impact(result, args), null, 2));
    else if (command === 'stats') console.log(JSON.stringify(stats(result, ...args), null, 2));
    else {
      const allowed = JSON.parse(readFileSync(join(configRoot, 'tools/dependencies/exceptions.json'), 'utf8'));
      let resultCheck;
      try {
        resultCheck = check(result, allowed);
      } catch (error) {
        if (!error.result) throw error;
        console.log(JSON.stringify(error.result));
        process.exit(1);
      }
      console.log(JSON.stringify(resultCheck, null, 2));
      if (resultCheck.unowned.length || resultCheck.multiple_owners.length || resultCheck.duplicate_modules || resultCheck.invalid_dependencies.length || resultCheck.invalid_citations.length || resultCheck.invalid_interfaces.length || resultCheck.invalid_roles.length || resultCheck.unapproved_adapter_caps.length || resultCheck.missing_interfaces.length || resultCheck.stale_pending_interfaces.length ||
          resultCheck.missing_ai_specs.length || resultCheck.stale_ai_specs.length ||
          resultCheck.unapproved.length || resultCheck.unapproved_cycle_pairs.length || resultCheck.stale_cycle_pairs.length || resultCheck.unapproved_interface_bypasses.length || resultCheck.stale_interface_bypasses.length) process.exitCode = 1;
    }
  }
}

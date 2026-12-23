import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {isBuiltin} from 'node:module';
import {dirname,relative,resolve,sep} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const root=fileURLToPath(new URL('../../../../../',import.meta.url));
// These modules are imported by multiple independently installed packages.
// Contracts forbid all package imports. Shared runtime adapters permit erased types only.
const boundaries:{path:string;types:boolean;file?:boolean}[]=[
  {path:'capability/contracts',types:true},
  {path:'capability/sdk/ts',types:false},
  {path:'capability/packages/desktop/server',types:false},
  {path:'capability/packages/ts-host/result.ts',types:false,file:true},
  ...['ts-delivery','ts-erasure','ts-health','ts-location','ts-memory','ts-model-settings',
    'ts-personal','ts-personality','ts-schedule', 'ts-sky-harness'].map(name=>({path:`capability/packages/${name}/server`,types:false})),
];
function sources(directory:string):string[]{
  return readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{
    const path=resolve(directory,entry.name);
    return entry.isDirectory()?sources(path):/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name)?[path]:[];
  });
}

test('shared contracts and runtime adapters resolve without consumer package dependencies',()=>{
  const violations:string[]=[];
  for(const boundary of boundaries)for(const file of boundary.file?[resolve(root,boundary.path)]:sources(resolve(root,boundary.path))){
    const original=readFileSync(file,'utf8');
    const source=boundary.types?original:ts.transpileModule(original,{
      compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext},
    }).outputText;
    const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
    const inspect=(specifier:ts.Node|undefined)=>{
      if(!specifier||!ts.isStringLiteralLike(specifier))return;
      const name=specifier.text;
      if(isBuiltin(name))return;
      const label=`${relative(root,file)} -> ${name}`;
      if(!name.startsWith('./')&&!name.startsWith('../')){violations.push(label);return;}
      const target=resolve(dirname(file),name);
      if(!boundaries.some(shared=>{
        const base=resolve(root,shared.path);
        return shared.file?target===base:target.startsWith(base+sep);
      }))violations.push(label+' (outside shared modules)');
    };
    const visit=(node:ts.Node)=>{
      if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))inspect(node.moduleSpecifier);
      if(ts.isExternalModuleReference(node))inspect(node.expression);
      if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument))inspect(node.argument.literal);
      if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||
        ts.isIdentifier(node.expression)&&node.expression.text==='require'))inspect(node.arguments[0]);
      ts.forEachChild(node,visit);
    };
    visit(ast);
  }
  assert.deepEqual(violations,[],'Keep installed dependencies in package-local wrappers.');
});

test('asynchronous tests do not judge wall-clock speed',()=>{
  const frozen=[
    {file:'memory-decision.test.ts',name:'trusted source decision → app D → original serial admission → referenced native tool → real L3 receipt',reason:'frozen; owner decision pending'},
    {file:'capability-wiring.test.ts',name:"a terminal phone result served as ${shape} survives its child's exit without another main report",reason:'frozen; owner decision pending'},
  ];
  const pythonGuards=new Map([
    ["tests/hermes/test_data_reset_pg.py:assert time.monotonic() < deadline, 'lock holder did not start'",'finite 60-second lock-holder hang guard'],
    ["tests/hermes/test_workshop_scope.py:assert time.monotonic() < deadline, 'failed transfer leaked a received descriptor'",'finite 60-second descriptor-release hang guard'],
  ]);
  const violations:string[]=[];
  for(const directory of ['01-product-half-finished/backend/phase0/gateway/tests','01-product-half-finished/backend/services/personal-aios-integration/tests'])
    for(const file of sources(resolve(root,directory)).filter(path=>/\.test\.[cm]?[jt]s$/.test(path))){
      const text=readFileSync(file,'utf8'),ast=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
      const measured=new Set<string>();
      const clockDifference=/\b(?:performance|Date)\.now\(\)\s*-\s*[A-Za-z_$]/u;
      const visit=(node:ts.Node)=>{
        if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.initializer&&/^\(?\s*(?:performance|Date)\.now\(\)\s*-\s*[A-Za-z_$]/u.test(node.initializer.getText(ast)))measured.add(node.name.text);
        if(ts.isCallExpression(node)){
          const callee=node.expression.getText(ast);
          if(/^(?:test|it)(?:\.(?:only|skip|todo))?$/u.test(callee)){
            const name=node.arguments[0]?.getText(ast)??'';
            for(const arg of node.arguments)if(ts.isObjectLiteralExpression(arg))for(const property of arg.properties)
              if(ts.isPropertyAssignment(property)&&property.name.getText(ast)==='timeout'){
                const pending:ts.Expression[]=[property.initializer];
                while(pending.length){const value=pending.pop()!;
                  if(ts.isConditionalExpression(value)){pending.push(value.whenTrue,value.whenFalse);continue;}
                  if(ts.isIdentifier(value)&&value.text==='TEST_HANG_TIMEOUT_MS')continue;
                  if(ts.isNumericLiteral(value)&&Number(value.text.replaceAll('_',''))>=60000)continue;
                  if(ts.isBinaryExpression(value)&&value.operatorToken.kind===ts.SyntaxKind.AsteriskToken){
                    const [guard,factor]:[ts.Expression,ts.Expression]=ts.isIdentifier(value.left)?[value.left,value.right]:[value.right,value.left];
                    if(ts.isIdentifier(guard)&&guard.text==='TEST_HANG_TIMEOUT_MS'&&ts.isNumericLiteral(factor)&&Number(factor.text.replaceAll('_',''))>=1)continue;
                  }
                  if(frozen.some(entry=>file.endsWith('/'+entry.file)&&name.includes(entry.name)))continue;
                  violations.push(`${relative(root,file)}:${ast.getLineAndCharacterOfPosition(value.getStart(ast)).line+1}: short or unverifiable whole-test timeout`);
                }
              }
          }
          if(/^(?:assert(?:\.(?:ok|equal|strictEqual|notEqual|deepEqual))?|expect)$/u.test(callee)){
            const assertion=node.arguments.map(arg=>arg.getText(ast)).join(' ');
            if(clockDifference.test(assertion)||[...measured].some(name=>new RegExp(`\\b${name}\\b`,'u').test(assertion)))
              violations.push(`${relative(root,file)}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1}: elapsed-time assertion`);
          }
        }
        ts.forEachChild(node,visit);
      };
      visit(ast);
    }
  const hermes=resolve(root,'tests/hermes');
  for(const entry of readdirSync(hermes,{withFileTypes:true,recursive:true}))if(entry.isFile()&&/^test_.*\.py$/u.test(entry.name)){
    const file=resolve(entry.parentPath,entry.name),path=relative(root,file),lines=readFileSync(file,'utf8').split('\n');
    const measured=new Set(lines.flatMap(line=>{const match=/^\s*(\w+)\s*=.*\btime\.(?:monotonic|perf_counter)\(\)\s*-/u.exec(line);return match?[match[1]!]:[];}));
    const clocks=new Set(lines.flatMap(line=>{const match=/\b(\w+)(?:\[[^\]]+\]\s*=|\.update\([^)]*=)\s*time\.(?:monotonic|perf_counter)\(\)/u.exec(line);return match?[match[1]!]:[];}));
    lines.forEach((line,index)=>{
      const timeout=/@pytest\.mark\.timeout\(\s*(?:timeout\s*=\s*)?([^,)]+)/u.exec(line);
      if(timeout&&(!/^\d+(?:\.\d+)?$/u.test(timeout[1]!.trim())||Number(timeout[1])<60))violations.push(`${path}:${index+1}: short or unverifiable whole-test timeout`);
      if(!/^\s*assert\b/u.test(line))return;
      if((/\btime\.(?:monotonic|perf_counter)\(\)\s*[<>=-]/u.test(line)||[...measured].some(name=>new RegExp(`\\b${name}\\b`,'u').test(line))||
        [...clocks].some(name=>new RegExp(`\\b${name}\\[[^\\]]+\\]\\s*-\\s*${name}\\[`,'u').test(line)))&&!pythonGuards.has(`${path}:${line.trim()}`))
        violations.push(`${path}:${index+1}: elapsed-time assertion`);
    });
  }
  assert.deepEqual(violations,[],'Wait for the event, or use a controlled clock; document exceptions in the allow-list.');
});

import {check,isIdentifier} from './contracts.ts';
import type {NativeProfile} from './owner-authority.ts';
import {harnessConsumerScope,nativeProfiles,validateHarnessRouteTable,type AgentHarnessClient,type AgentHarnessPort,
  type HarnessBindingPort,type HarnessConsumerScope,type HarnessRouteTable,type HarnessRunBinding,type HarnessTaskProfile,type NativeLegacyExtensions} from './harness-port.ts';

export class HarnessRouter implements AgentHarnessClient {
  private readonly harnesses:ReadonlyMap<string,AgentHarnessPort & HarnessBindingPort & Partial<NativeLegacyExtensions>>;
  private readonly extensions:Partial<NativeLegacyExtensions>;
  private routes:HarnessRouteTable;

  constructor(options:{harnesses:Readonly<Record<string,AgentHarnessPort>>;routes:HarnessRouteTable;extensions?:Partial<NativeLegacyExtensions>}) {
    this.harnesses=new Map(Object.entries(options.harnesses));
    check(this.harnesses.size&&[...this.harnesses.keys()].every(isIdentifier),'HARNESS_ROUTE_INVALID');
    this.extensions=options.extensions??{};
    this.routes=validateHarnessRouteTable(options.routes,new Set(this.harnesses.keys()));
  }
  routeTable(){return this.routes;}
  setRoutes(next:HarnessRouteTable){this.routes=validateHarnessRouteTable(next,new Set(this.harnesses.keys()));}

  private requireHarness(id:string) {
    const harness=this.harnesses.get(id);
    check(harness,'HARNESS_ROUTE_TARGET_UNKNOWN');
    return harness;
  }
  private route(task:HarnessTaskProfile) {
    const {profiles}=this.routes;
    return profiles&&Object.hasOwn(profiles,task)?profiles[task]!:this.routes.default;
  }
  resolveHarnessTarget(taskProfile:HarnessTaskProfile,profile:NativeProfile) {
    const harness_id=this.route(taskProfile),home=this.profileHome(profile,harness_id);
    return {harness_id,...(home?{profile_home:home}:{})};
  }
  profileHome(profile:NativeProfile='default',harnessId:string=this.routes.default) {
    return this.requireHarness(harnessId).profileHome?.(profile);
  }
  profileHomes() {
    const homes=new Set<string>();
    for(const harness of this.harnesses.values()){
      if(harness.profileHomes){
        for(const home of harness.profileHomes())if(home)homes.add(home);
      }else for(const profile of nativeProfiles){
        const home=harness.profileHome?.(profile);
        if(home)homes.add(home);
        else if(profile==='default')homes.add('default');
      }
    }
    return homes.size?[...homes]:['default'];
  }
  consumerScope(binding:HarnessRunBinding) {
    return harnessConsumerScope(binding,(profile,id)=>this.profileHome(profile,id));
  }
  private resolveBoundHarness(scope?:HarnessConsumerScope) {
    if(scope?.harness_id!==undefined)return this.requireHarness(scope.harness_id);
    check(this.harnesses.size===1,'HARNESS_RUN_BINDING_REQUIRED',409);
    return this.harnesses.values().next().value!;
  }
  async ready(maximumBytes:number) {
    const ids=new Set([this.routes.default,...Object.values(this.routes.profiles??{})]);
    return (await Promise.all([...ids].map(id=>this.requireHarness(id).ready(maximumBytes)))).every(Boolean);
  }
  async create(...args:Parameters<AgentHarnessPort['create']>) {
    const scope=args[3];
    return this.requireHarness(scope?.harness_id??this.route(scope?.task_profile??'default')).create(...args);
  }
  async status(...args:Parameters<AgentHarnessPort['status']>){return this.resolveBoundHarness(args[1]).status(...args);}
  async cancel(...args:Parameters<AgentHarnessPort['cancel']>){return this.resolveBoundHarness(args[1]).cancel(...args);}
  async amendRun(...args:Parameters<AgentHarnessPort['amendRun']>){return this.resolveBoundHarness(args[3]).amendRun(...args);}
  async approve(...args:Parameters<AgentHarnessPort['approve']>){return this.resolveBoundHarness(args[3]).approve(...args);}
  async events(...args:Parameters<AgentHarnessPort['events']>){return this.resolveBoundHarness(args[4]).events(...args);}

  private extensionHost<K extends keyof NativeLegacyExtensions>(op:K,...bound:[]|[HarnessConsumerScope|undefined]):Partial<NativeLegacyExtensions> {
    return this.extensions[op]?this.extensions:
      bound.length?this.resolveBoundHarness(bound[0]):this.requireHarness(this.routes.default);
  }
  supportsExtension(op:keyof NativeLegacyExtensions):boolean {
    return typeof this.extensionHost(op)[op]==='function';
  }
  private extension<K extends keyof NativeLegacyExtensions>(op:K,...bound:[]|[HarnessConsumerScope|undefined]):NativeLegacyExtensions[K] {
    const host=this.extensionHost(op,...bound),method=host[op];
    check(method,'HARNESS_EXTENSION_UNSUPPORTED',501);
    return method.bind(host) as NativeLegacyExtensions[K];
  }
  async session(...args:Parameters<NativeLegacyExtensions['session']>){return this.extension('session',args[1])(...args);}
  async messages(...args:Parameters<NativeLegacyExtensions['messages']>){
    return args[4]!==undefined?this.extension('messages',args[4])(...args):this.extension('messages')(...args);
  }
  async completion(...args:Parameters<NativeLegacyExtensions['completion']>){return this.extension('completion',args[2])(...args);}
  async observeChild(...args:Parameters<NativeLegacyExtensions['observeChild']>){return this.extension('observeChild',args[1])(...args);}
  async exportChild(...args:Parameters<NativeLegacyExtensions['exportChild']>){return this.extension('exportChild',args[3])(...args);}
  async capability(...args:Parameters<NativeLegacyExtensions['capability']>){return this.extension('capability')(...args);}
  async reminders(...args:Parameters<NativeLegacyExtensions['reminders']>){return this.extension('reminders')(...args);}
  async mirrorCallTurn(...args:Parameters<NativeLegacyExtensions['mirrorCallTurn']>){return this.extension('mirrorCallTurn')(...args);}
  async sessions(...args:Parameters<NativeLegacyExtensions['sessions']>){return this.extension('sessions')(...args);}
  async analyzeVision(...args:Parameters<NativeLegacyExtensions['analyzeVision']>){return this.extension('analyzeVision')(...args);}
  async classifyCall(...args:Parameters<NativeLegacyExtensions['classifyCall']>){return this.extension('classifyCall')(...args);}
  async auxiliary(...args:Parameters<NativeLegacyExtensions['auxiliary']>){return this.extension('auxiliary')(...args);}
}

export function createHarnessRouter(options:ConstructorParameters<typeof HarnessRouter>[0]) {
  return new HarnessRouter(options);
}

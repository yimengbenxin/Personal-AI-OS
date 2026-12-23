import {bundledPackagePolicies} from '../packages.ts';
import type {CapabilityGateway} from '../gateway.ts';
import type {CapabilityHostPort} from '../../harness-port.ts';
import {check} from '../../contracts.ts';

/** Project the host's managed package selection into the existing gateway catalog. */
export class BundledPackages {
  private gateway:CapabilityGateway; private host:CapabilityHostPort;
  private managed:Set<string>|undefined;
  constructor(gateway:CapabilityGateway, host:CapabilityHostPort) {this.gateway=gateway;this.host=host;}

  async refresh():Promise<Set<string>> {
    const state:{tools:string[];managed_packages:string[]} = await this.host.capability('package-list', {});
    const names = this.managed = new Set(state.managed_packages), tools = new Set(state.tools);
    for (const [identity,tool] of this.gateway.tools) {
      if (!tool.principal_id && names.has(tool.package)) this.gateway.tools.delete(identity);
    }
    for (const [identity,tool] of bundledPackagePolicies) {
      if (names.has(tool.package) && tools.has(identity)) this.gateway.tools.set(identity,tool);
    }
    return tools;
  }

  async ensure(names:string[]):Promise<void> {
    const requested=names.filter(name=>name.startsWith('mcp__'));
    const missing=requested.filter(name=>!this.gateway.resolve(name));
    const managed=requested.some(name=>{
      const tool=this.gateway.resolve(name)?.tool;
      return tool && !tool.principal_id && (this.managed?.has(tool.package) ?? tool.runtime_host==='dedicated');
    });
    if (!missing.length && !managed) return;
    const active=await this.refresh();
    check(!missing.some(name=>active.has(name)&&!this.gateway.resolve(name)),
      'CAPABILITY_PACKAGE_MANIFEST_UNAVAILABLE',503);
  }
}

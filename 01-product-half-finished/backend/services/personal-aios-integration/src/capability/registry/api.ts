import {succeeded,effect} from '../../../../../../../capability/sdk/ts/receipt.ts';
import type {CapabilityRegistry} from './registry.ts';
import type {PackageContext, PackageFiles} from './interfaces.ts';

/** Mount under the existing authenticated internal gateway. Context comes from admission. */
export async function capabilityRegistryRoute(registry: CapabilityRegistry, context: PackageContext,
  action: 'find' | 'check' | 'publish' | 'rollback' | 'status' | 'monitor', body: any) {
  switch (action) {
    case 'find':
      if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 1000) throw new Error('query_invalid');
      return registry.find(context, body.query);
    case 'check': {
      const checked=await (body.candidate_id ? registry.checked(context, body.candidate_id) : registry.check(context, body.files as PackageFiles));
      await context.receipt?.('capability-registry:check',succeeded({content:[{key:'candidate_checked',
        text:`Capability candidate ${checked.candidate_id} checked; offline contract evidence accepted.`,provenance:'observed'}]}));
      return checked;
    }
    case 'publish': {
      const published=await registry.publish(context, body.candidate_id);
      await context.receipt?.('capability-registry:publish',succeeded({content:[{key:'package_published',
        text:`Capability ${published.version.name} published version ${published.version.version}.`,provenance:'observed'},
        {key:'enabled_digest',text:published.version.digest,provenance:'observed'}],
        effects:[effect('self_change',published.version.name,'published','service_ack',
          'Enabled-package authority acknowledges this checked version.',published.version.digest)]}));
      return published;
    }
    case 'rollback': {
      const rollback=await registry.rollback(context, body.name ?? '');
      await context.receipt?.('capability-registry:rollback',succeeded({content:[{key:'package_rollback',
        text:`Capability ${rollback.name}: ${rollback.outcome}.`,provenance:'observed'}],
        effects:[effect('self_change',rollback.name,'rollback','service_ack','Enabled-package authority committed rollback.',rollback.restored?.digest??null)]}));
      return rollback;
    }
    case 'status': return registry.status(context, body.name ?? '', body.include_files === true);
    case 'monitor': return registry.monitor(context, body.name);
  }
}

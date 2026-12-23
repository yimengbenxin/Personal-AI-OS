// Test-only merge interface: manifest policy maps task_type to effect and delegates to the gateway consent authority.
export async function decide<D>(
  gate:(call:{effect:string;target:string;task_type:string;scope_allowed:boolean;consent_required:boolean;
    invocation?:'interactive'|'background'|'cron'})=>Promise<D>,
  policy:{effect_by_arg:Record<string,Record<string,string>>},
  args:{task_type:string;recipient?:string;invocation?:'interactive'|'background'|'cron'}
):Promise<D>{
  const effect=policy.effect_by_arg['$.task_type']![args.task_type]!;
  return gate({effect,target:effect==='send'?args.recipient??'':'phone',task_type:args.task_type,
    scope_allowed:true,consent_required:true,...(args.invocation?{invocation:args.invocation}:{})});
}

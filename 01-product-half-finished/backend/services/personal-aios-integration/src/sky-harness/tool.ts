import {check} from '../contracts.ts';
import type {PlatformOperation} from '../platform-operation.ts';
import {validateSkyHarnessToolInput} from '../sky-harness-contract.ts';
import type {SkyHarnessController} from './controller.ts';

export function skyHarnessOperations({controller}:{controller:SkyHarnessController|undefined}):PlatformOperation[]{
  return [{id:'platform:sky_harness',async run(args,context){
    check(controller,'SKY_HARNESS_NOT_CONFIGURED',503);
    validateSkyHarnessToolInput(args);
    return controller.run(args,context);
  }}];
}

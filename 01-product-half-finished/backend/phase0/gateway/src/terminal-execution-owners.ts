/** Source ownership of terminal executions from construction through successful close/join. */
export function createTerminalExecutionOwners<T extends {bridge:{close?:()=>void|Promise<void>}}>() {
  const owners=new Set<T>();
  const close=async(owner:T)=>{
    await owner.bridge.close?.();
    owners.delete(owner);
  };
  return {
    get size(){return owners.size;},
    add(owner:T){owners.add(owner);},
    close,
    closeAll(){return Promise.allSettled([...owners].map(close));},
  };
}

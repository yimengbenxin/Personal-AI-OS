const storage=new URL('../../src/storage.ts',import.meta.url).href,wrapper=new URL('./records-layout-storage.ts',import.meta.url).href;
export async function resolve(specifier,context,next){
  const result=await next(specifier,context);
  return result.url===storage&&context.parentURL!==wrapper?{...result,url:wrapper}:result;
}

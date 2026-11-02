import {PosixStorage as FilesDefault} from '../../src/storage.ts';
export * from '../../src/storage.ts';
/** PosixStorage with the records writer as its default; see records-layout.mjs. */
export class PosixStorage extends FilesDefault {
  constructor(root:string,options:ConstructorParameters<typeof FilesDefault>[1]={}){super(root,{layout:'records',...options});}
}

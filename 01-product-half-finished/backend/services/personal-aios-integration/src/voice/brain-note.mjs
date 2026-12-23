/** @param {Pick<import('./contracts.ts').BrainNote, 'kind'|'behind'>} note */
export function brainNoteMarker({ kind, behind }, continued = false) {
  const label = kind === 'progress' ? '进度' : behind ? '结果·没算上主人后来说的话' : '结果'
  return `【主脑·${label}${continued ? '·续' : ''}】`
}

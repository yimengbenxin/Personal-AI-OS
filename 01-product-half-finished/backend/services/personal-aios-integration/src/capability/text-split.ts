const PROTECTED = /!?\[[^\]]*\]\([^)]+\)|(?:qr:)?https?:\/\/[^\s。，；：！？）】」』"']+/gu;
const SENTENCE = /[^。！？!?\n]+[。！？!?]?/gu;
const SENTENCE_WITH_SEMICOLON = /[^。！？!?；;\n]*(?:[。！？!?；;]+[”’"'）)」』]*|\n|$)/gu;

/** Split Chinese/English prose into sentences without breaking Markdown links/images or URLs. */
export function splitProtectedSentences(text: string, options: {includeSemicolon?: boolean} = {}): string[] {
  if (!text) return [];
  let pad = '';
  while (text.includes(`\uE000${pad}[`) || text.includes(`]${pad}\uE001`)) pad += '_';
  const open = `\uE000${pad}[`, close = `]${pad}\uE001`, spans: string[] = [];
  const masked = text.replace(PROTECTED, match => `${open}${spans.push(match) - 1}${close}`);
  const parts = (masked.match(options.includeSemicolon ? SENTENCE_WITH_SEMICOLON : SENTENCE) ?? []).filter(Boolean);
  if (!spans.length) return parts;
  const restore = new RegExp(`\\uE000${pad}\\[(\\d+)\\]${pad}\\uE001`, 'gu');
  return parts.map(part => part.replace(restore, (_, index) => spans[Number(index)]!));
}

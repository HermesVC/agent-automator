// Категорії виводу моделі і порядок за часом. Чисті функції, без DOM.

export const OUTPUT_KINDS = [
  { id: 'thinking', label: 'kind_thinking' },
  { id: 'text', label: 'kind_text' },
  { id: 'code', label: 'kind_code' },
  { id: 'tool', label: 'kind_tool' },
  { id: 'tool_result', label: 'kind_tool_result' },
];

export function defaultOutputKinds() {
  return Object.fromEntries(OUTPUT_KINDS.map((k) => [k.id, true]));
}

// Фенсований код у відповіді стає окремим блоком kind=code. Решта лишається текстом.
export function expandOutputBlock(block) {
  const kind = block?.kind || 'text';
  if (kind !== 'text') return [{ ...block, kind }];
  const text = String(block?.text || '');
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  const parts = [];
  let last = 0;
  let match;
  while ((match = re.exec(text))) {
    const prose = text.slice(last, match.index).trim();
    if (prose) parts.push({ ...block, kind: 'text', text: prose });
    const lang = String(match[1] || '').trim();
    const body = match[2].replace(/\n$/, '');
    if (body.trim()) parts.push({ ...block, kind: 'code', name: lang || block.name || '', text: body });
    last = match.index + match[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail) parts.push({ ...block, kind: 'text', text: tail });
  if (!parts.length) return [{ ...block, kind: 'text' }];
  return parts;
}

export function orderOutputBlocks(blocks, sort) {
  const dir = sort === 'desc' ? -1 : 1;
  return blocks
    .map((block, index) => ({ block, index }))
    .sort((a, b) => {
      const ta = Date.parse(a.block.at || '');
      const tb = Date.parse(b.block.at || '');
      const aOk = !Number.isNaN(ta);
      const bOk = !Number.isNaN(tb);
      if (aOk && bOk && ta !== tb) return (ta - tb) * dir;
      return (a.index - b.index) * dir;
    })
    .map((item) => item.block);
}

export function selectOutputBlocks(blocks, kinds, sort) {
  const expanded = [];
  for (const block of blocks || []) expanded.push(...expandOutputBlock(block));
  const visible = expanded.filter((block) => kinds?.[block.kind] !== false);
  return orderOutputBlocks(visible, sort);
}

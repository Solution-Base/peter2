// Read only text and formatting. Never mount clipboard markup.
export function whatsappClipboard(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  function read(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof HTMLElement)) return '';
    const tag = node.tagName;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME'].includes(tag)) return '';
    if (tag === 'BR') return '\n';
    let text = Array.from(node.childNodes, read).join('');
    const style = node.style;
    const markers = [
      ['PRE', 'CODE'].includes(tag) ? '```' : '',
      ['B', 'STRONG'].includes(tag) ||
      style.fontWeight === 'bold' ||
      Number(style.fontWeight) >= 600
        ? '*'
        : '',
      ['I', 'EM'].includes(tag) || style.fontStyle === 'italic' ? '_' : '',
      ['S', 'STRIKE', 'DEL'].includes(tag) ||
      style.textDecoration.includes('line-through')
        ? '~'
        : '',
    ];
    for (const mark of markers)
      if (mark && text.trim() && !text.trim().startsWith(mark))
        text = text.replace(
          /^(\s*)([\s\S]*?)(\s*)$/,
          (_, before, body, after) => before + mark + body + mark + after
        );
    if (tag === 'LI') text = '- ' + text;
    return ['P', 'DIV', 'LI', 'PRE'].includes(tag) && !text.endsWith('\n')
      ? text + '\n'
      : text;
  }
  return Array.from(template.content.childNodes, read)
    .join('')
    .replace(/\n$/, '');
}

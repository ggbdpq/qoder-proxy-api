const hasNewline = text => text.includes('\n') || text.includes('\r');

// 只扫描新分片，跨分片的行在遇到换行时合并。
export function createSseParser() {
  const lineParts = [];
  let pendingCR = false;
  let id = '';
  let event = 'message';
  let dataLines = [];
  let hasField = false;

  function applyLine(line, out) {
    if (!line) {
      if (!hasField) return;
      out.push({ id, event, data: dataLines.join('\n') });
      id = '';
      event = 'message';
      dataLines = [];
      hasField = false;
      return;
    }
    if (line.charCodeAt(0) === 58) return; // ':' 注释/心跳行
    const sep = line.indexOf(':');
    const field = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? '' : line.slice(sep + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    if (field === 'data') { dataLines.push(value); hasField = true; }
    else if (field === 'event') { event = value || 'message'; hasField = true; }
    else if (field === 'id') { id = value; hasField = true; }
  }

  return {
    push(chunk) {
      const out = [];
      if (!chunk.length) return out;
      if (pendingCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
      pendingCR = chunk.endsWith('\r');
      if (!hasNewline(chunk)) {
        if (chunk) lineParts.push(chunk);
        return out;
      }
      const lines = chunk.split(/\r\n?|\n/);
      const tail = lines.pop();
      for (const line of lines) {
        if (lineParts.length) {
          lineParts.push(line);
          applyLine(lineParts.join(''), out);
          lineParts.length = 0;
        } else applyLine(line, out);
      }
      if (tail) lineParts.push(tail);
      return out;
    },
    flush() {
      const out = [];
      if (lineParts.length > 0) applyLine(lineParts.splice(0).join(''), out);
      applyLine('', out);
      return out;
    },
  };
}

export function parseSseChunk(buffer, chunkText) {
  // 只有新换行才可能闭合事件，长行分片无需反复扫描已有前缀。
  if (!hasNewline(chunkText)) return { events: [], remainder: buffer + chunkText };
  const parts = (buffer + chunkText).split(/(?:\r\n|\r(?!\n)|\n){2}/);
  const remainder = (parts.pop() ?? '').replace(/^[\r\n]+/, '');
  return { events: parts.map(parseSseBlock).filter(Boolean), remainder };
}

export function parseSseBlock(block) {
  return createSseParser().push(block + '\n\n')[0] || null;
}

export function decodeSseData(data) {
  if (data == null || data === '' || data === '[DONE]') return data;
  try { return JSON.parse(data); } catch { return data; }
}

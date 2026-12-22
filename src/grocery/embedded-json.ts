/** Reading the JSON a shop embeds in its pages, without evaluating any of its script. */

/** The text a Next.js app-router page streams in its self.__next_f.push([1,"…"]) calls. */
export function nextFlightText(html: string): string {
  let out = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { out += JSON.parse(m[1]); } catch { /* a broken chunk only loses its own text */ }
  }
  return out;
}

/** The JSON object or array that starts at `start`, or undefined when it is cut off or invalid. */
export function jsonValueAt(text: string, start: number): any {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      if (--depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; }
      }
    }
  }
  return undefined;
}

/** Every object or array stored under `key`, in page order. */
export function jsonValuesOf(text: string, key: string): any[] {
  const out: any[] = [];
  const mark = `"${key}":`;
  for (let i = text.indexOf(mark); i !== -1; i = text.indexOf(mark, i + mark.length)) {
    const start = i + mark.length;
    if (text[start] !== '{' && text[start] !== '[') continue;
    const value = jsonValueAt(text, start);
    if (value !== undefined) out.push(value);
  }
  return out;
}

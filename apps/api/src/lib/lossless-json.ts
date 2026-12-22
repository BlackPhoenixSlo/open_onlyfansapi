const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

function keepNumber(_key: string, value: unknown, context?: { source?: string }) {
  const source = context?.source;
  return typeof value === 'number' && source !== undefined && String(value) !== source ? rawJSON(source) : value;
}

export const needsNumericSource = (text: string): boolean => /\d{16}|\d[.eE]|-0/.test(text);

export const parseLossless = (text: string): unknown =>
  needsNumericSource(text) ? JSON.parse(text, keepNumber) : JSON.parse(text);

// What an operator may read about an unexpected error: its class, its code and the
// place in server/. The message stays out, because it can quote private text.
const word = (value) => typeof value === 'string' && /^[\w.-]{1,64}$/u.test(value) ? value : undefined;
export function errorFacts(error) {
  const frames = typeof error?.stack === 'string' ? error.stack.split('\n').filter((line) => /^\s+at /u.test(line) && !line.includes('node_modules')) : [];
  const place = frames.map((line) => /\/server\/((?:[\w-]+\/)*[\w.-]+\.mjs:\d+)/u.exec(line)?.[1]).find(Boolean);
  const code = word(error?.code), errcode = Number.isInteger(error?.errcode) ? error.errcode : undefined;
  return { error: word(error?.name) ?? 'unknown', ...(code === undefined ? {} : { code }), ...(errcode === undefined ? {} : { errcode }), at: place ?? null };
}

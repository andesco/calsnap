import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  .replace('export class TeamSnapAuth', 'globalThis.TeamSnapAuth = class TeamSnapAuth')
  .replace('export default {', 'globalThis.worker = {');

export function runtime(fetch = async () => { throw new Error('Unexpected upstream request'); }) {
  const context = vm.createContext({ Request, Response, Headers, URL, URLSearchParams, AbortSignal,
    TextEncoder, TextDecoder, crypto: globalThis.crypto, fetch,
    console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(source, context);
  return context;
}

// A single real TeamSnapAuth object over in-memory storage.
export function authNamespace(context, env, initial) {
  const data = new Map(initial ? [['auth', initial]] : []);
  const object = new context.TeamSnapAuth({ storage: {
    get: async key => structuredClone(data.get(key)),
    put: async (key, value) => { data.set(key, structuredClone(value)); },
  } }, env);
  return {
    idFromName: name => name,
    get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }),
    stored: () => data.get('auth'),
  };
}

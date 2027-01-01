/** Loads client.js the way the page does, with stand-ins for the browser. */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export function loadClient(globals = {}) {
  let bundle
  const store = new Map()
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Intl, crypto, atob, btoa, Date,
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value) } },
    WebSocket: { OPEN: 1 },
    ...globals,
  }
  sandbox.window = { __ModuleLoader__: { load: (entry) => { bundle = entry } } }
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), sandbox)
  return bundle.factory(() => ({ createElement: () => null }))
}

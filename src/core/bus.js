const handlers = {}
export const on = (ev, fn) => { (handlers[ev] ??= []).push(fn) }
export const emit = (ev, ...args) => { for (const f of handlers[ev] ?? []) { try { f(...args) } catch (e) { console.error(e) } } }
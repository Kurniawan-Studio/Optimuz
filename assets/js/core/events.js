/**
 * Minimal synchronous event bus.
 *
 * Deliberately not a framework: modules publish domain events and subscribe
 * to them. Handlers are isolated so one bad subscriber cannot break the rest.
 */
export function createBus() {
  const map = new Map();

  return {
    on(event, handler) {
      if (!map.has(event)) map.set(event, new Set());
      map.get(event).add(handler);
      return () => this.off(event, handler);
    },

    once(event, handler) {
      const off = this.on(event, (...args) => { off(); handler(...args); });
      return off;
    },

    off(event, handler) {
      map.get(event)?.delete(handler);
    },

    emit(event, payload) {
      const set = map.get(event);
      if (!set) return 0;
      let delivered = 0;
      for (const handler of Array.from(set)) {
        try {
          handler(payload);
          delivered += 1;
        } catch (err) {
          // One broken listener must never silence the others.
          console.error(`[OPTIMUS] listener gagal pada "${event}"`, err);
        }
      }
      return delivered;
    },

    clear(event) {
      if (event === undefined) map.clear();
      else map.delete(event);
    },

    size(event) {
      return map.get(event)?.size ?? 0;
    },
  };
}

/** Application-wide bus. Events are documented in `docs/events.md` style below:
 *
 *  - `engine:ready`      { info }
 *  - `engine:error`      { message }
 *  - `project:changed`   { project }
 *  - `project:deleted`   { id }
 *  - `run:completed`     { run }
 *  - `scenario:changed`  { projectId }
 *  - `nav:changed`       { route }
 *  - `toast`             { tone, title, text }
 */
export const bus = createBus();

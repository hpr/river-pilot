// Code Mode QuickJS surface. Retained closure keeps the host bridge private;
// model scripts only see the globals installed on `globalThis`.
(bridge, toolCatalog, skillCatalog) => {
  const MODULES_UNAVAILABLE = 'Code Mode scripts cannot load modules';
  const RUNTIME_PROBES = new Set(['then', 'toJSON', 'toString', 'valueOf', 'constructor']);
  const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
  const CELL_FRAME = /cell\.js:(\d+):(\d+)/;
  const parse = JSON.parse.bind(JSON);
  const stringify = JSON.stringify.bind(JSON);
  const toText = String;
  const wellFormed =
    typeof String.prototype.toWellFormed === 'function'
      ? Function.prototype.call.bind(String.prototype.toWellFormed)
      : s => s;

  const rendered = value => {
    switch (typeof value) {
      case 'string':
        return value;
      case 'object':
      case 'function':
      case 'symbol':
        return value === null ? 'null' : (stringify(value) ?? 'undefined');
      default:
        return toText(value);
    }
  };

  const callerLine = () => {
    const stack = new Error().stack;
    if (typeof stack !== 'string') return null;
    const match = CELL_FRAME.exec(stack);
    return match ? Number(match[1]) : null;
  };

  const pending = new Map();
  const timers = new Map();
  let placedTimers = 0;

  class ToolError extends Error {
    constructor(message) {
      super(message);
      this.name = 'ToolError';
    }
  }

  const offered = new Set(toolCatalog.map(({ name }) => name));
  const call = (name, args) => {
    if (!offered.has(name)) {
      return Promise.reject(new ToolError(`the cell has no tool named ${name}`));
    }
    const line = callerLine();
    return new Promise((resolve, reject) => {
      const id = bridge('call', stringify({ name, arguments: args ?? {}, line }));
      pending.set(id, { resolve, reject });
    });
  };

  const emitText = value => {
    bridge('text', wellFormed(rendered(value)));
  };

  const log = (...args) => {
    if (args.length === 0) return;
    if (args.length === 1) {
      emitText(args[0]);
    } else {
      emitText(args.map(rendered).join(' '));
    }
  };

  const frozenTools = Object.freeze(
    toolCatalog.map(entry =>
      Object.freeze({
        name: entry.name,
        group: entry.group,
        signature: entry.signature,
        summary: entry.summary,
        description: entry.description,
      })
    )
  );

  const frozenSkills = Object.freeze(
    skillCatalog.map(entry =>
      Object.freeze({
        name: entry.name,
        scope: entry.scope,
        description: entry.description,
        path: entry.path,
      })
    )
  );

  Object.assign(globalThis, {
    tools: new Proxy(
      {},
      {
        get: (held, key) => {
          if (typeof key !== 'string') return undefined;
          if (RUNTIME_PROBES.has(key) && !offered.has(key)) return Reflect.get(held, key);
          return args => call(key, args);
        },
      }
    ),
    ALL_TOOLS: frozenTools,
    ALL_SKILLS: frozenSkills,
    text: emitText,
    console: Object.freeze({
      log,
      info: log,
      warn: log,
      error: log,
    }),
    image: url => {
      const match = typeof url === 'string' ? IMAGE_DATA_URL.exec(url) : null;
      if (match === null || match[2].length % 4 !== 0) {
        throw new TypeError('image() expects a nonempty inline base64 PNG/JPEG/GIF/WebP data URL');
      }
      bridge('image', url);
    },
    ToolError,
    setTimeout: (callback, delay = 0, ...args) => {
      if (typeof callback !== 'function') throw new TypeError('setTimeout expects a function');
      const id = String(++placedTimers);
      const ms = Number(delay);
      bridge('set_timer', stringify({ id, delay_ms: Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0 }));
      timers.set(id, () => callback(...args));
      return Number(id);
    },
    clearTimeout: id => {
      const key = String(id);
      if (timers.delete(key)) bridge('clear_timer', key);
    },
    require: () => {
      throw new Error(MODULES_UNAVAILABLE);
    },
  });

  return (kind, id, payload, failed) => {
    if (kind === 'timer') {
      const callback = timers.get(id);
      timers.delete(id);
      if (callback) callback();
      return;
    }
    const promise = pending.get(id);
    pending.delete(id);
    if (!promise) return;
    if (failed) {
      promise.reject(new ToolError(typeof payload === 'string' ? payload : rendered(payload)));
    } else {
      promise.resolve(parse(payload));
    }
  };
}

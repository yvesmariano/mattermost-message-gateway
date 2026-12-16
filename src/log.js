const levels = { debug: 10, info: 20, warn: 30, error: 40 };

export function makeLogger(level = "info") {
  const min = levels[level] ?? levels.info;
  const out = (lvl) => (...args) => {
    if (levels[lvl] < min) return;
    const fn = lvl === "debug" ? "log" : lvl;
    console[fn](new Date().toISOString(), lvl.toUpperCase(), ...args);
  };
  return { debug: out("debug"), info: out("info"), warn: out("warn"), error: out("error") };
}

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

'use strict';

const {updateSettings} = require('../runtime/settings-store.cjs');
const {loadDiscordConfig, discordConfigFrom} = require('./discord-channel.cjs');

const ready = config => config.configured && config.allowlist.length > 0;
const sameBot = (a, b) => a.token === b.token && a.appId === b.appId && a.hasSavedToken === b.hasSavedToken;

// The channel holds this exact config object. Update allowlists in place,
// but never apply another identity to a logged-in client or auto-connect on
// a settings read. Only restore() at boot and an explicit Start may connect.
function createDiscordFeature({config, configPath, env, secretCodec, channel, outbox, onStop}) {
  const read = () => loadDiscordConfig({configPath, env, secretCodec});
  let running = false, pending = null, closed = false, generation = 0;
  let stopping = Promise.resolve();
  const active = () => running || !!pending;

  function disconnect() {
    generation++;
    pending = null;
    running = false;
    outbox.stop();
    onStop?.();
    stopping = channel.stop();
    return stopping;
  }

  function apply(next) {
    const detach = active() && (!ready(next) || !sameBot(config, next) || (config.enabled && !next.enabled));
    Object.assign(config, next);
    return detach ? disconnect() : stopping;
  }

  function persist(enabled) {
    // Recheck identity inside the settings transaction. A concurrent
    // removal/replacement must win over a late successful login.
    const next = updateSettings(configPath, data => {
      const current = discordConfigFrom(data.discord, env);
      if (enabled && (!ready(current) || !sameBot(config, current))) return current;
      data.discord ??= {};
      data.discord.enabled = enabled;
      return {...current, enabled};
    }, {secretCodec});
    return apply(next);
  }

  async function start(restore = false) {
    if (closed) return false;
    const settled = apply(read());
    if (!ready(config) || (restore && !config.enabled)) return false;
    if (running) return true;
    if (pending) return pending;
    const id = ++generation;
    pending = (async () => {
      try {
        await settled;
        if (id !== generation) return false;
        const started = await channel.start();
        if (!started || id !== generation) return false;
        // Persist only successful Start actions, never a rejected login.
        if (restore) await apply(read());
        else await persist(true);
        if (id !== generation || !config.enabled) return false;
        outbox.start();
        running = true;
        return true;
      } finally {
        if (id === generation) {
          pending = null;
          if (!running) await disconnect();
        }
      }
    })();
    return pending;
  }

  async function stop() {
    // Even a failed settings write must not leave the live bot attached.
    const detached = disconnect();
    try {
      if (config.enabled || read().enabled) await persist(false);
    } finally { await detached; }
  }

  function status() {
    const live = channel.status();
    return {
      configured: config.configured, enabled: config.enabled, running, starting: !!pending,
      connected: !!live.connected, allowlistCount: live.allowlistCount || 0, presence: live.presence || null,
    };
  }
  return {
    active, status, start, stop,
    restore: () => start(true),
    refresh: () => apply(read()),
    close() { closed = true; return disconnect(); },
  };
}

module.exports = {createDiscordFeature};

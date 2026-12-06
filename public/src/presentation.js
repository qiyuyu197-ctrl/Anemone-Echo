/**
 * Presentation registry for the "hold current track" setting.
 *
 * A module that can be on screen (stage, wallpaper, pet, ...) registers a
 * provider whose isPresenting() resolves to true while it is actually being
 * displayed. The player asks this registry when a track ends; any active
 * provider holds the current track instead of advancing the queue.
 */

const providers = new Map();

export function registerPresentationProvider(name, provider) {
  if (!name || typeof provider?.isPresenting !== 'function') return () => {};
  providers.set(name, provider);
  return () => {
    if (providers.get(name) === provider) providers.delete(name);
  };
}

export async function isPresentationActive() {
  for (const provider of providers.values()) {
    try {
      if (await provider.isPresenting()) return true;
    } catch {
      // A broken provider must not stop playback.
    }
  }
  return false;
}

import { useEffect, useState, useSyncExternalStore } from 'react';
import { getPlugins } from '../services/api';

const empty = { plugins: [], can_manage: false, host_api: null, resolved: false };
const listeners = new Set();
let state = empty;
let pending;
let epoch = 0;

export const setPluginRegistry = (next) => {
  if (!Array.isArray(next?.plugins) || ![1, 2].includes(next.host_api)) return;
  epoch += 1;
  state = { ...next, resolved: true };
  listeners.forEach(listener => listener());
};

export const refreshPlugins = () => {
  if (!pending) {
    const requestEpoch = epoch;
    pending = Promise.resolve().then(getPlugins).then(next => {
      if (requestEpoch === epoch) setPluginRegistry(next);
    }, () => {}).finally(() => {
      pending = null;
      if (!state.resolved) {
        state = { ...state, resolved: true };
        listeners.forEach(listener => listener());
      }
    });
  }
  return pending;
};

export const isNewerPluginVersion = (first, second) => first.localeCompare(second, 'en', { numeric: true }) > 0;

export const compatiblePluginReleases = (catalog, hostAPI) => {
  const releases = new Map();
  for (const release of catalog) {
    const previous = releases.get(release.id);
    if ((release.host_api === 1 || release.host_api === hostAPI) && (!previous || isNewerPluginVersion(release.version, previous.version))) {
      releases.set(release.id, release);
    }
  }
  return releases;
};

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// Recreate read-only pages after the host completes authentication. Worker
// operations can include writes and must never be replayed by this mechanism.
export function usePortableSessionRevision() {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const renew = () => setRevision(value => value + 1);
    const renewService = event => {
      if (event.detail?.target_service === 'cas') renew();
    };
    window.addEventListener('neu-auth-recovered', renew);
    window.addEventListener('neu-service-auth-recovered', renewService);
    return () => {
      window.removeEventListener('neu-auth-recovered', renew);
      window.removeEventListener('neu-service-auth-recovered', renewService);
    };
  }, []);
  return revision;
}

export function usePlugins(active = true) {
  const registry = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (!active) return undefined;
    refreshPlugins();
    const refresh = () => refreshPlugins();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [active]);
  return registry;
}

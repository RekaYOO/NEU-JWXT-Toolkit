export const demoMode = process.env.REACT_APP_DEMO === 'true';

export const appLocation = () => demoMode
  ? new URL(window.location.hash.slice(1) || '/', window.location.origin)
  : window.location;

export const demoMode = process.env.REACT_APP_DEMO === 'true';

export const demoFeatures = new Set([
  'scores', 'academic-report', 'course-outlines', 'timetable', 'course-selection', 'export',
]);

export const appLocation = () => demoMode
  ? new URL(window.location.hash.slice(1) || '/', window.location.origin)
  : window.location;

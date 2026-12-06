import { useCachedResource } from '../resources/ResourceStore';
import {
  deleteFestivalActivitiesCache, downloadFestivalCertificates, getFestivalActivities,
  getFestivalServiceStatus, updateFestivalSettings,
} from '../services/api';

export const festivalBindings = Object.freeze({
  deleteFestivalActivitiesCache, downloadFestivalCertificates, getFestivalActivities,
  getFestivalServiceStatus, updateFestivalSettings,
  useActivities: options => useCachedResource('festival-activities', options),
});

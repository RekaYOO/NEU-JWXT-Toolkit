import { useCachedResource } from '../resources/ResourceStore';
import {
  deleteFestivalActivitiesCache, downloadFestivalCertificate, downloadFestivalCertificates, getFestivalActivities,
  getFestivalServiceStatus, updateFestivalSettings,
} from '../services/api';

export const festivalBindings = Object.freeze({
  deleteFestivalActivitiesCache, downloadFestivalCertificate, downloadFestivalCertificates, getFestivalActivities,
  getFestivalServiceStatus, updateFestivalSettings,
  useActivities: options => useCachedResource('festival-activities', options),
});

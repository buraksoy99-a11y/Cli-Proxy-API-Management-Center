/**
 * Locale-aware text for the tank farm: countdowns and percentages.
 *
 * Kept apart from tankModel.ts so the model stays free of i18n. Percent order
 * is a translation concern (Turkish writes `%72`), so it goes through
 * `quota_tank.percent` rather than string concatenation.
 */

import type { TFunction } from 'i18next';
import { durationParts } from './tankModel';

/** Keeps `2 gün 3 sa` or `23 Ara 14:32` on one line when the sentence around it wraps. */
const unbroken = (text: string) => text.replace(/ /g, '\u00a0');

export function formatTankDuration(t: TFunction, ms: number): string {
  const parts = durationParts(ms);
  return unbroken(t(`quota_tank.${parts.key}`, parts.values));
}

export function formatTankPercent(t: TFunction, value: number): string {
  return t('quota_tank.percent', { value: Math.round(value) });
}

/** A day, for deadlines that are not close: `27 Ara`. Within a day it is a moment. */
export function formatTankDay(language: string, ms: number, nowMs: number): string {
  if (ms - nowMs < 24 * 60 * 60 * 1000) return formatTankMoment(language, ms, nowMs);
  return unbroken(new Date(ms).toLocaleDateString(language, { day: 'numeric', month: 'short' }));
}

/** A clock time today, otherwise a date and time: `14:32`, `23 Ara 14:32`. */
export function formatTankMoment(language: string, ms: number, nowMs: number): string {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date(nowMs).toDateString();
  return unbroken(
    date.toLocaleString(language, {
      ...(sameDay ? {} : { day: 'numeric', month: 'short' }),
      hour: '2-digit',
      minute: '2-digit',
    })
  );
}

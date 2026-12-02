import { MutationRecord } from '../types';

const LAST_REMINDER_DATE_KEY = 'tokenpro_last_reminder_date';
const LAST_SUMMARY_PERIOD_KEY = 'tokenpro_last_summary_period';

export function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (!isNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (!isNotificationSupported()) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch (err) {
    console.warn('Failed to request notification permission:', err);
    return Notification.permission;
  }
}

export async function showLocalBrowserNotification(title: string, body: string): Promise<boolean> {
  if (!isNotificationSupported() || Notification.permission !== 'granted') {
    return false;
  }

  try {
    if ('serviceWorker' in navigator) {
      const registration = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (registration && 'showNotification' in registration) {
        await registration.showNotification(title, {
          body,
          icon: '/icon.png',
          badge: '/icon.png',
          tag: 'tokenku-daily-reminder',
        });
        return true;
      }
    }

    new Notification(title, {
      body,
      icon: '/icon.png',
      tag: 'tokenku-daily-reminder',
    });
    return true;
  } catch (err) {
    console.warn('Failed to display local notification:', err);
    return false;
  }
}

export function getLocalDateString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function hasRecordedToday(mutations: MutationRecord[]): boolean {
  const today = getLocalDateString();
  return mutations.some((m) => getLocalDateString(new Date(m.timestamp)) === today);
}

export function isPastReminderTime(reminderTime: string = '20:00'): boolean {
  const [hhStr, mmStr] = reminderTime.split(':');
  const targetHour = parseInt(hhStr || '20', 10);
  const targetMinute = parseInt(mmStr || '0', 10);
  if (isNaN(targetHour) || isNaN(targetMinute)) return false;

  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const targetMinutes = targetHour * 60 + targetMinute;
  return currentMinutes >= targetMinutes;
}

export function getLastReminderDate(): string | null {
  try {
    return localStorage.getItem(LAST_REMINDER_DATE_KEY);
  } catch {
    return null;
  }
}

export function markReminderShownToday(): void {
  try {
    localStorage.setItem(LAST_REMINDER_DATE_KEY, getLocalDateString());
  } catch {
    // ignore storage errors
  }
}

export function getSummaryPeriodKey(schedule: 'weekly' | 'monthly', date: Date = new Date()): string {
  if (schedule === 'monthly') {
    return `monthly-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }
  // ISO-like week identifier (Monday start)
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  return `weekly-${getLocalDateString(d)}`;
}

export function getLastSummaryPeriodSent(): string | null {
  try {
    return localStorage.getItem(LAST_SUMMARY_PERIOD_KEY);
  } catch {
    return null;
  }
}

export function markSummaryPeriodSent(periodKey: string): void {
  try {
    localStorage.setItem(LAST_SUMMARY_PERIOD_KEY, periodKey);
  } catch {
    // ignore storage errors
  }
}

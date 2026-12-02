export interface MutationRecord {
  id?: string;
  timestamp: string; // ISO String
  remainingKwh: number; // Sisa kWh on the meter
  mutation: number; // Difference from previous reading
  type: 'consumption' | 'topup' | 'initial';
  notes: string;
}

export interface AppSettings {
  telegramToken: string;
  telegramChatId: string;
  lowThreshold: number; // Low threshold in kWh (e.g., 10 or 15)
  kwhTariff?: number; // Price per kWh (e.g., 1444.7)
  telegramEnabled: boolean;
  theme?: 'light' | 'dark';
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  supabaseEmail?: string;
  supabasePassword?: string;
  reminderEnabled?: boolean;
  reminderTime?: string; // HH:mm format, e.g., '20:00'
  reminderTelegramEnabled?: boolean;
  telegramSummarySchedule?: 'off' | 'weekly' | 'monthly';
}

export interface PendingSyncQueue {
  adds: string[]; // Local record IDs or timestamps waiting to sync
  deletes: Array<{ id?: string; timestamp: string }>; // Deleted records waiting to delete on Supabase
  settingsPending: boolean;
}

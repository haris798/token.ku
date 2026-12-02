import { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Toaster, toast } from 'react-hot-toast';
import {
  loadLocalSettings,
  saveLocalSettings,
  loadLocalMutations,
  saveLocalMutation,
  deleteLocalMutation,
  seedLocalData,
  loadSupabaseMutations,
  deleteSupabaseMutation,
  mirrorAllToSupabase,
  deduplicateMutations,
  cleanSupabaseDuplicates,
  loadSupabaseSettings,
  saveSupabaseSettings,
  syncLocalStorageWithRoomDb,
  loadPendingSyncQueue,
  savePendingSyncQueue,
  queuePendingAdd,
  removePendingAdd,
  queuePendingDelete,
  markSettingsPending,
  getLastSyncedAt,
  setLastSyncedAt,
  countPendingSyncItems
} from './lib/db';
import {
  sendTelegramNotification,
  buildTelegramSummaryReport,
  buildTelegramReminderMessage
} from './lib/telegram';
import {
  hasRecordedToday,
  isPastReminderTime,
  getLastReminderDate,
  markReminderShownToday,
  getLocalDateString,
  showLocalBrowserNotification,
  getSummaryPeriodKey,
  getLastSummaryPeriodSent,
  markSummaryPeriodSent
} from './lib/reminders';
import { MutationRecord, AppSettings } from './types';

// Icons
import {
  LayoutDashboard,
  History,
  Settings as SettingsIcon,
  Zap,
  Loader2,
  AlertTriangle,
  TrendingUp,
  Cloud,
  CloudOff,
  RefreshCw,
  Bell,
  X,
  Copy,
  Sun,
  Moon,
  Plus,
  Database
} from 'lucide-react';

// Components
import Dashboard from './components/Dashboard';
import ManualInput from './components/ManualInput';
import HistoryTable from './components/HistoryTable';
import SettingsPanel from './components/SettingsPanel';

// ✅ INLINE HOOK: Deteksi koneksi internet (menghindari error file tidak ditemukan)
function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [dataLoading, setDataLoading] = useState(false);
  const [mutations, setMutations] = useState<MutationRecord[]>(() => loadLocalMutations());
  const [settings, setSettings] = useState<AppSettings>(() => loadLocalSettings());
  const [showSupabaseErrorModal, setShowSupabaseErrorModal] = useState(false);
  const [activeTab, setActiveTab] = useState<'dashboard' | 'input' | 'prediction' | 'history' | 'settings'>('dashboard');
  const [isSaving, setIsSaving] = useState(false);
  
  const isCloudflareProxy = useMemo(() => {
    return window.location.hostname === 'token.haris443.workers.dev' || window.location.hostname.includes('workers.dev');
  }, []);

  // ✅ BARU: State & Refs untuk Offline-First, Sync Queue, & Pengingat
  const isOnline = useOnlineStatus();
  const isLoadingDataRef = useRef(false);
  const prevOnlineRef = useRef(isOnline);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncVersion, setSyncVersion] = useState(0);
  const [lastSyncedAt, setLastSyncedAtState] = useState<string | null>(() => getLastSyncedAt());
  const [reminderDismissed, setReminderDismissed] = useState(false);
  const [isSendingSummary, setIsSendingSummary] = useState(false);

  const bumpSyncState = () => {
    setSyncVersion((v) => v + 1);
    setLastSyncedAtState(getLastSyncedAt());
  };

  
  

  useEffect(() => {
    const initialize = async () => {
      try {
        // 1. Baca data lokal secara sinkron untuk offline-first
        const loadedSettings = loadLocalSettings();
        setSettings(loadedSettings);
        
        let localMutations = loadLocalMutations();
        const uniqueLocal = deduplicateMutations(localMutations);
        if (uniqueLocal.length !== localMutations.length) {
          localStorage.setItem('tokenpro_mutations', JSON.stringify(uniqueLocal));
          localMutations = uniqueLocal;
        }
        setMutations(localMutations);

        if (!loadedSettings.supabaseUrl || !loadedSettings.supabaseAnonKey) {
          setActiveTab('settings');
        }
      } catch (err) {
        console.error("Initialization error:", err);
      } finally {
        // 2. Langsung matikan layar loading agar UI tampil seketika
        setLoading(false);
      }

      // 3. Jalankan sinkronisasi cloud di background
      loadAppConfigAndData();
    };
    initialize();
  }, []);

  // ✅ Auto-sync saat koneksi kembali online
  useEffect(() => {
    const wasOffline = prevOnlineRef.current === false;
    const isNowOnline = isOnline === true;
    
    if (wasOffline && isNowOnline) {
      console.log('[App] Connection restored, auto-syncing...');
      toast.success('Koneksi pulih! Melakukan sinkronisasi data...');
      loadAppConfigAndData(false);
    }
    
    prevOnlineRef.current = isOnline;
  }, [isOnline]);

  // ✅ Auto-sync berkala di background (tiap 60s) & saat jendela aktif
  useEffect(() => {
    const intervalId = setInterval(() => {
      if (navigator.onLine && settings?.supabaseUrl && settings?.supabaseAnonKey) {
        console.log('[App] Auto-sync Supabase running in background...');
        loadAppConfigAndData(true);
      }
    }, 60000);

    const handleFocus = () => {
      if (navigator.onLine && settings?.supabaseUrl && settings?.supabaseAnonKey) {
        console.log('[App] Window focus, background auto-syncing...');
        loadAppConfigAndData(true);
      }
    };

    window.addEventListener('focus', handleFocus);

    return () => {
      clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
    };
  }, [settings?.supabaseUrl, settings?.supabaseAnonKey]);

  useEffect(() => {
    if (settings?.theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [settings?.theme]);

  // ✅ REFACTOR: Offline-first + Sync Queue + Race condition guard
  const loadAppConfigAndData = async (isSilent: boolean = false): Promise<boolean> => {
    // GUARD: Cegah race condition (double load)
    if (isLoadingDataRef.current) {
      console.log('[loadAppConfigAndData] Skipped: already loading');
      return false;
    }
    isLoadingDataRef.current = true;
    let syncSuccess = false;

    try {
      // ═══════════════════════════════════════════════════════
      // STEP 1: BACA DATA LOKAL DULU (OFFLINE-FIRST)
      // ═══════════════════════════════════════════════════════
      let loadedSettings = loadLocalSettings();
      setSettings(loadedSettings);

      let localMutations = loadLocalMutations();
      const uniqueLocal = deduplicateMutations(localMutations);
      if (uniqueLocal.length !== localMutations.length) {
        localStorage.setItem('tokenpro_mutations', JSON.stringify(uniqueLocal));
        localMutations = uniqueLocal;
      }
      setMutations(localMutations);

      // ═══════════════════════════════════════════════════════
      // STEP 2: CEK KONEKSI INTERNET
      // ═══════════════════════════════════════════════════════
      const hasInternet = navigator.onLine;
      const hasSupabaseConfig = !!(loadedSettings.supabaseUrl && loadedSettings.supabaseAnonKey);

      if (!hasInternet || !hasSupabaseConfig) {
        if (!hasInternet && hasSupabaseConfig && !isSilent) {
          toast('Mode Offline: Menampilkan data lokal terakhir. Sinkronisasi ditunda.', { icon: '⚠️' });
        }
        return false; // Selesai - data lokal sudah di-set
      }

      // ═══════════════════════════════════════════════════════
      // STEP 3: ONLINE + ADA CONFIG → Sync ke Supabase
      // ═══════════════════════════════════════════════════════
      setIsSyncing(true);
      if (!isSilent) setDataLoading(true);

      try {
        await syncLocalStorageWithRoomDb();

        loadedSettings = loadLocalSettings();
        localMutations = loadLocalMutations();

        // Filter out items queued for deletion so RoomDB doesn't resurrect them
        const queue = loadPendingSyncQueue();
        const queuedDeleteTimestamps = new Set(queue.deletes.map((d) => d.timestamp));
        const queuedDeleteIds = new Set(queue.deletes.map((d) => d.id).filter(Boolean) as string[]);
        if (queuedDeleteTimestamps.size > 0 || queuedDeleteIds.size > 0) {
          localMutations = localMutations.filter(
            (m) => !queuedDeleteTimestamps.has(m.timestamp) && !(m.id && queuedDeleteIds.has(m.id))
          );
          localStorage.setItem('tokenpro_mutations', JSON.stringify(localMutations));
        }

        const uniqueLocalSync = deduplicateMutations(localMutations);
        if (uniqueLocalSync.length !== localMutations.length) {
          localStorage.setItem('tokenpro_mutations', JSON.stringify(uniqueLocalSync));
          localMutations = uniqueLocalSync;
        }
        setSettings(loadedSettings);
        setMutations(localMutations);

        // 3a. Proses antrean hapus offline terlebih dahulu
        let remainingDeletes = [...queue.deletes];
        let deletedCount = 0;
        if (queue.deletes.length > 0) {
          const nextDeletes: Array<{ id?: string; timestamp: string }> = [];
          for (const delItem of queue.deletes) {
            try {
              const identifier =
                delItem.id &&
                !delItem.id.startsWith('local-') &&
                !delItem.id.startsWith('sample-') &&
                !delItem.id.startsWith('sb-')
                  ? delItem.id
                  : delItem.timestamp;
              await deleteSupabaseMutation(
                loadedSettings.supabaseUrl!,
                loadedSettings.supabaseAnonKey!,
                identifier
              );
              deletedCount++;
            } catch (delErr) {
              console.warn('[loadAppConfigAndData] Failed queued delete:', delErr);
              nextDeletes.push(delItem);
            }
          }
          remainingDeletes = nextDeletes;
        }

        // 3b. Sinkronkan pengaturan (jika pending push ke cloud, atau tarik dari cloud)
        let remainingSettingsPending = queue.settingsPending;
        if (queue.settingsPending) {
          try {
            await saveSupabaseSettings(
              loadedSettings.supabaseUrl!,
              loadedSettings.supabaseAnonKey!,
              loadedSettings
            );
            remainingSettingsPending = false;
          } catch (setPushErr) {
            console.warn('[loadAppConfigAndData] Failed to push pending settings:', setPushErr);
          }
        } else {
          try {
            const remoteSettings = await loadSupabaseSettings(
              loadedSettings.supabaseUrl!,
              loadedSettings.supabaseAnonKey!
            );
            if (remoteSettings) {
              loadedSettings = {
                ...loadedSettings,
                telegramToken: remoteSettings.telegramToken ?? loadedSettings.telegramToken,
                telegramChatId: remoteSettings.telegramChatId ?? loadedSettings.telegramChatId,
                lowThreshold:
                  remoteSettings.lowThreshold !== undefined
                    ? remoteSettings.lowThreshold
                    : loadedSettings.lowThreshold,
                kwhTariff:
                  remoteSettings.kwhTariff !== undefined
                    ? remoteSettings.kwhTariff
                    : loadedSettings.kwhTariff,
                telegramEnabled:
                  remoteSettings.telegramEnabled !== undefined
                    ? remoteSettings.telegramEnabled
                    : loadedSettings.telegramEnabled,
                theme: remoteSettings.theme ?? loadedSettings.theme,
                supabaseUrl: remoteSettings.supabaseUrl || loadedSettings.supabaseUrl,
                supabaseAnonKey: remoteSettings.supabaseAnonKey || loadedSettings.supabaseAnonKey,
              };
              saveLocalSettings(loadedSettings);
              setSettings(loadedSettings);
            }
          } catch (err) {
            console.warn('[loadAppConfigAndData] Failed to load remote settings:', err);
          }
        }

        cleanSupabaseDuplicates(loadedSettings.supabaseUrl!, loadedSettings.supabaseAnonKey!).catch((err) =>
          console.warn('[loadAppConfigAndData] Failed to clean Supabase duplicates:', err)
        );

        let syncedAdds = 0;
        if (localMutations.length > 0) {
          try {
            const res = await mirrorAllToSupabase(
              loadedSettings.supabaseUrl!,
              loadedSettings.supabaseAnonKey!,
              localMutations
            );
            syncedAdds = res.successCount;
          } catch (err) {
            console.warn('[loadAppConfigAndData] Failed to mirror local data:', err);
          }
        }

        try {
          let loadedMutations = await loadSupabaseMutations(
            loadedSettings.supabaseUrl!,
            loadedSettings.supabaseAnonKey!
          );
          if (remainingDeletes.length > 0) {
            const remTs = new Set(remainingDeletes.map((d) => d.timestamp));
            const remIds = new Set(remainingDeletes.map((d) => d.id).filter(Boolean) as string[]);
            loadedMutations = loadedMutations.filter(
              (m) => !remTs.has(m.timestamp) && !(m.id && remIds.has(m.id))
            );
          }
          localStorage.setItem('tokenpro_mutations', JSON.stringify(loadedMutations));
          setMutations(loadedMutations);

          savePendingSyncQueue({
            adds: [],
            deletes: remainingDeletes,
            settingsPending: remainingSettingsPending,
          });
          setLastSyncedAt();
          syncSuccess = true;

          if (!isSilent && (syncedAdds > 0 || deletedCount > 0)) {
            const parts: string[] = [];
            if (syncedAdds > 0) parts.push(`${syncedAdds} data baru`);
            if (deletedCount > 0) parts.push(`${deletedCount} penghapusan`);
            toast.success(`Sinkronisasi selesai (${parts.join(', ')} dikirim ke Supabase).`);
          }
        } catch (err) {
          console.warn('[loadAppConfigAndData] Failed to pull from Supabase, keeping local data:', err);
        }
      } catch (err) {
        console.error('[loadAppConfigAndData] Sync error, fallback to local:', err);
      } finally {
        setIsSyncing(false);
        bumpSyncState();
        if (!isSilent) setDataLoading(false);
      }
    } finally {
      isLoadingDataRef.current = false;
    }
    return syncSuccess;
  };

  const handleManualSync = async () => {
    if (!settings?.supabaseUrl || !settings?.supabaseAnonKey) {
      toast.error('Konfigurasi Supabase belum diisi. Silakan lengkapi di Pengaturan.');
      setActiveTab('settings');
      return;
    }
    if (!navigator.onLine) {
      toast('Perangkat sedang offline. Data akan otomatis disinkronkan saat online.', { icon: '📡' });
      return;
    }
    const ok = await loadAppConfigAndData(false);
    if (ok) {
      const remaining = countPendingSyncItems(loadLocalMutations(), true);
      if (remaining === 0) {
        toast.success('Semua data telah sinkron dengan Supabase Cloud!');
      }
    } else {
      toast.error('Sinkronisasi gagal atau sedang berjalan.');
    }
  };

  // ✅ FIX: handleAddMutation - retroaktif akurat + Telegram fix + Sync Queue
  const handleAddMutation = async (newRecord: {
    remainingKwh: number;
    timestamp: string;
    notes: string;
    type: 'consumption' | 'topup' | 'initial';
  }) => {
    if (!settings) return;
    setIsSaving(true);

    try {
      const newTimestamp = new Date(newRecord.timestamp).getTime();

      // Urutkan kronologis
      const chronological = [...mutations].sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
      );

      // ✅ FIX: Cari record terdekat SEBELUM timestamp input (bukan yang terbaru)
      const prevRecord =
        chronological.filter((r) => new Date(r.timestamp).getTime() < newTimestamp).pop() ?? null;

      let mutation = 0;
      let finalType = newRecord.type;

      if (prevRecord) {
        mutation = newRecord.remainingKwh - prevRecord.remainingKwh;
        finalType = mutation >= 0 ? 'topup' : 'consumption';
      } else {
        finalType = 'initial';
      }

      const recordToSave = {
        timestamp: newRecord.timestamp,
        remainingKwh: newRecord.remainingKwh,
        mutation,
        type: finalType,
        notes: newRecord.notes,
      };

      // OFFLINE-FIRST: Simpan lokal DULU & tandai antrean sync
      const updatedLocal = saveLocalMutation(recordToSave);
      setMutations(updatedLocal);

      const hasInternet = navigator.onLine;
      const hasSupabase = !!(settings.supabaseUrl && settings.supabaseAnonKey);

      if (hasSupabase) {
        queuePendingAdd(recordToSave.timestamp);
        bumpSyncState();
      }

      if (hasInternet && hasSupabase) {
        toast.success('Pencatatan berhasil disimpan.');
        setIsSyncing(true);
        // Background sync
        mirrorAllToSupabase(settings.supabaseUrl!, settings.supabaseAnonKey!, updatedLocal)
          .then(async () => {
            removePendingAdd(recordToSave.timestamp);
            const updated = await loadSupabaseMutations(
              settings.supabaseUrl!,
              settings.supabaseAnonKey!
            );
            setMutations(updated);
            localStorage.setItem('tokenpro_mutations', JSON.stringify(updated));
            setLastSyncedAt();
          })
          .catch((err) => console.warn('Background sync failed (queued locally):', err))
          .finally(() => {
            setIsSyncing(false);
            bumpSyncState();
          });
      } else if (!hasInternet && hasSupabase) {
        toast('Mode Offline: Data tersimpan di lokal. Akan otomatis di-sync saat online.', { icon: '🔄' });
      } else {
        toast.success('Pencatatan berhasil disimpan di lokal.');
      }

      // ✅ FIX: Telegram alert berdasarkan STATE TERKINI, bukan record input
      if (settings.telegramEnabled && navigator.onLine) {
        const currentLatest = [...updatedLocal].sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        )[0];

        if (currentLatest && currentLatest.remainingKwh <= settings.lowThreshold) {
          const formattedDate = new Date(currentLatest.timestamp).toLocaleString('id-ID', {
            dateStyle: 'medium',
            timeStyle: 'short',
          });
          const alertMsg = `⚠️ *Token.ku - Sisa kWh Rendah!* ⚠️\n\n🔋 *Sisa kWh:* ${currentLatest.remainingKwh.toFixed(2)} kWh\n📉 *Ambang Batas:* ${settings.lowThreshold.toFixed(2)} kWh\n⏰ *Waktu:* ${formattedDate}\n\n📝 *Catatan:* ${currentLatest.notes || '-'}\n\nSegera lakukan pengisian token.`;

          const telSuccess = await sendTelegramNotification(
            settings.telegramToken,
            settings.telegramChatId,
            alertMsg
          );

          if (telSuccess) {
            toast('Peringatan saldo rendah terkirim ke Telegram.', { icon: '⚠️' });
          } else {
            toast.error('Notifikasi Telegram gagal terkirim.');
          }
        }
      }

      setActiveTab('dashboard');
    } catch (err) {
      console.error('[handleAddMutation] Error:', err);
      toast.error('Gagal menyimpan pencatatan.');
    } finally {
      setIsSaving(false);
    }
  };

  // ✅ FIX: handleDeleteMutation - pakai id + queue offline deletes
  const handleDeleteMutation = async (id: string) => {
    if (!settings) return;
    setIsSaving(true);

    const recordToDelete = mutations.find((m) => m.id && String(m.id) === String(id));

    try {
      // Delete lokal by id
      const updatedLocal = deleteLocalMutation(id);
      setMutations(updatedLocal);

      const hasInternet = navigator.onLine;
      const hasSupabase = !!(settings.supabaseUrl && settings.supabaseAnonKey);

      if (hasInternet && hasSupabase && recordToDelete) {
        toast.success('Pencatatan berhasil dihapus.');
        setIsSyncing(true);
        const identifier =
          recordToDelete.id &&
          !recordToDelete.id.startsWith('local-') &&
          !recordToDelete.id.startsWith('sample-') &&
          !recordToDelete.id.startsWith('sb-')
            ? recordToDelete.id
            : recordToDelete.timestamp;

        deleteSupabaseMutation(settings.supabaseUrl!, settings.supabaseAnonKey!, identifier)
          .then(async () => {
            const updated = await loadSupabaseMutations(
              settings.supabaseUrl!,
              settings.supabaseAnonKey!
            );
            setMutations(updated);
            localStorage.setItem('tokenpro_mutations', JSON.stringify(updated));
            setLastSyncedAt();
          })
          .catch((sbErr) => {
            console.error('[handleDeleteMutation] Supabase delete failed, queued:', sbErr);
            queuePendingDelete({ id: recordToDelete.id, timestamp: recordToDelete.timestamp });
          })
          .finally(() => {
            setIsSyncing(false);
            bumpSyncState();
          });
      } else if (!hasInternet && hasSupabase && recordToDelete) {
        queuePendingDelete({ id: recordToDelete.id, timestamp: recordToDelete.timestamp });
        bumpSyncState();
        toast('Mode Offline: Dihapus dari lokal. Perubahan akan disinkronkan saat online.', { icon: '🔄' });
      } else {
        toast.success('Pencatatan berhasil dihapus dari penyimpanan lokal.');
      }
    } catch (err) {
      console.error('[handleDeleteMutation] Error:', err);
      toast.error('Gagal menghapus data.');
    } finally {
      setIsSaving(false);
    }
  };

  const toggleTheme = async () => {
    if (!settings) return;
    const currentTheme = settings.theme || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    const updatedSettings: AppSettings = {
      ...settings,
      theme: newTheme,
    };
    await handleSaveSettings(updatedSettings, true);
  };

  const handleAutoSaveLocal = (newSettings: AppSettings) => {
    saveLocalSettings(newSettings);
    setSettings(newSettings);
  };

  const handleSaveSettings = async (newSettings: AppSettings, silent: boolean = false) => {
    setIsSaving(true);
    try {
      saveLocalSettings(newSettings);
      setSettings(newSettings);

      const localMutations = loadLocalMutations();

      if (newSettings.supabaseUrl && newSettings.supabaseAnonKey) {
        if (!navigator.onLine) {
          markSettingsPending(true);
          bumpSyncState();
          setMutations(localMutations);
          if (!silent) toast('Mode Offline: Pengaturan disimpan lokal & akan di-sync saat online.', { icon: '🔄' });
          return;
        }

        (window as any).__missingTable = false;
        setIsSyncing(true);
        try {
          let supabaseSettingsDetails = '';
          try {
            await saveSupabaseSettings(newSettings.supabaseUrl, newSettings.supabaseAnonKey, newSettings);
            markSettingsPending(false);
            supabaseSettingsDetails = ' Pengaturan disimpan ke cloud';
          } catch (setErr) {
            console.warn('Could not save settings to Supabase:', setErr);
            supabaseSettingsDetails = ' (Tabel token_settings tidak ditemukan, simpan lokal sukses)';
            (window as any).__missingTable = true;
          }

          let syncDetails = '';
          if (localMutations.length > 0) {
            try {
              const syncResult = await mirrorAllToSupabase(
                newSettings.supabaseUrl,
                newSettings.supabaseAnonKey,
                localMutations
              );
              if (syncResult.successCount > 0) {
                syncDetails = ` (Menyinkronkan ${syncResult.successCount} data log baru, melewati ${syncResult.failedCount} data duplikat)`;
              } else if (syncResult.failedCount > 0) {
                syncDetails = ` (Semua ${syncResult.failedCount} data sudah sinkron)`;
              }
            } catch (syncErr) {
              console.warn('Failed to auto-mirror existing data to Supabase during config update:', syncErr);
            }
          }

          const loadedMutations = await loadSupabaseMutations(
            newSettings.supabaseUrl,
            newSettings.supabaseAnonKey
          );
          localStorage.setItem('tokenpro_mutations', JSON.stringify(loadedMutations));
          setMutations(loadedMutations);
          setLastSyncedAt();

          if ((window as any).__missingTable) {
            (window as any).__missingTable = false;
            setShowSupabaseErrorModal(true);
            if (!silent) toast(`Konfigurasi disimpan secara lokal!`, { icon: '⚠️' });
          } else {
            if (!silent) toast.success(`${supabaseSettingsDetails} & sync data Supabase${syncDetails}.`);
          }
        } catch (err) {
          console.error('Failed to load from new Supabase config, using local instead:', err);
          markSettingsPending(true);
          setMutations(localMutations);
          if (!silent) toast('Konfigurasi disimpan secara lokal. Supabase baru tidak dapat dihubungi.', { icon: '⚠️' });
        } finally {
          setIsSyncing(false);
          bumpSyncState();
        }
      } else {
        setMutations(localMutations);
        if (!silent) toast.success('Konfigurasi berhasil disimpan secara lokal.');
      }
    } catch (err) {
      console.error('Error saving settings:', err);
      if (!silent) toast.error('Gagal menyimpan konfigurasi.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleMirrorAllToSupabase = async (
    url: string,
    key: string
  ): Promise<{ successCount: number; failedCount: number }> => {
    const res = await mirrorAllToSupabase(url, key, mutations);
    setLastSyncedAt();
    bumpSyncState();
    return res;
  };

  const handleCleanDuplicates = async () => {
    if (!settings) return;
    setIsSaving(true);
    try {
      let sbCleaned = 0;

      if (settings.supabaseUrl && settings.supabaseAnonKey && navigator.onLine) {
        try {
          const res = await cleanSupabaseDuplicates(settings.supabaseUrl, settings.supabaseAnonKey);
          sbCleaned = res.cleanedCount;
        } catch (sbErr) {
          console.error('Failed to clean duplicates from Supabase:', sbErr);
        }
      }

      const localMutations = loadLocalMutations();
      const uniqueLocal = deduplicateMutations(localMutations);
      localStorage.setItem('tokenpro_mutations', JSON.stringify(uniqueLocal));

      if (settings.supabaseUrl && settings.supabaseAnonKey && navigator.onLine) {
        const loadedMutations = await loadSupabaseMutations(
          settings.supabaseUrl,
          settings.supabaseAnonKey
        );
        localStorage.setItem('tokenpro_mutations', JSON.stringify(loadedMutations));
        setMutations(loadedMutations);
        setLastSyncedAt();
        bumpSyncState();
      } else {
        setMutations(uniqueLocal);
      }

      const totalRemoved = localMutations.length - uniqueLocal.length + sbCleaned;
      if (totalRemoved > 0) {
        toast.success(`Berhasil membersihkan ${totalRemoved} data duplikat!`);
      } else {
        toast.success('Semua data sudah bersih dari duplikat.');
      }
    } catch (err) {
      console.error('Error cleaning duplicates:', err);
      toast.error('Gagal membersihkan data duplikat.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSeedSampleData = async () => {
    setIsSaving(true);
    try {
      const seeded = seedLocalData();
      setSettings(seeded.settings);
      setMutations(seeded.mutations);
      toast.success('Data log dan pengaturan contoh berhasil diimpor ke penyimpanan lokal!');
    } catch (err) {
      console.error('Error seeding data:', err);
      toast.error('Gagal mengimpor data contoh.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSendTelegramSummary = async (period: 'weekly' | 'monthly') => {
    if (!settings?.telegramToken || !settings?.telegramChatId) {
      toast.error('Token Bot dan Chat ID Telegram belum diatur.');
      setActiveTab('settings');
      return;
    }
    if (!navigator.onLine) {
      toast.error('Tidak dapat mengirim ringkasan Telegram saat offline.');
      return;
    }
    setIsSendingSummary(true);
    try {
      const reportMsg = buildTelegramSummaryReport(mutations, settings, period);
      const ok = await sendTelegramNotification(
        settings.telegramToken.trim(),
        settings.telegramChatId.trim(),
        reportMsg
      );
      if (ok) {
        toast.success(
          `Ringkasan ${period === 'weekly' ? 'mingguan' : 'bulanan'} berhasil dikirim ke Telegram!`
        );
      } else {
        toast.error('Gagal mengirim ringkasan ke Telegram. Periksa Token/Chat ID.');
      }
    } finally {
      setIsSendingSummary(false);
    }
  };

  const lastRecord = useMemo(() => {
    if (mutations.length === 0) return null;
    return [...mutations].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())[0];
  }, [mutations]);

  const hasSupabaseConfig = Boolean(settings?.supabaseUrl && settings?.supabaseAnonKey);

  const pendingSyncCount = useMemo(() => {
    return countPendingSyncItems(mutations, hasSupabaseConfig);
  }, [mutations, hasSupabaseConfig, syncVersion]);

  const pendingAddTimestamps = useMemo(() => {
    if (!hasSupabaseConfig) return new Set<string>();
    const queue = loadPendingSyncQueue();
    const set = new Set<string>(queue.adds);
    mutations.forEach((m) => {
      if (m.id && m.id.startsWith('local-')) {
        set.add(m.timestamp);
      }
    });
    return set;
  }, [mutations, hasSupabaseConfig, syncVersion]);

  const recordedToday = useMemo(() => hasRecordedToday(mutations), [mutations]);

  const showDailyReminderBanner = useMemo(() => {
    if (!settings?.reminderEnabled || reminderDismissed || recordedToday) return false;
    return isPastReminderTime(settings.reminderTime || '20:00');
  }, [settings?.reminderEnabled, settings?.reminderTime, reminderDismissed, recordedToday]);

  // ✅ Scheduler: Pengingat Catat Harian & Laporan Berkala Telegram
  useEffect(() => {
    const checkSchedules = async () => {
      if (!settings) return;

      // 1. Pengingat catat meteran harian
      if (
        settings.reminderEnabled &&
        !hasRecordedToday(mutations) &&
        isPastReminderTime(settings.reminderTime || '20:00')
      ) {
        const today = getLocalDateString();
        if (getLastReminderDate() !== today) {
          markReminderShownToday();
          await showLocalBrowserNotification(
            '⏰ Pengingat Catat Token.ku',
            'Hari ini belum ada catatan sisa kWh. Yuk catat sekarang agar prediksi tetap akurat!'
          );
          if (
            settings.reminderTelegramEnabled &&
            settings.telegramEnabled &&
            navigator.onLine &&
            settings.telegramToken &&
            settings.telegramChatId
          ) {
            const msg = buildTelegramReminderMessage(lastRecord, settings.lowThreshold);
            await sendTelegramNotification(settings.telegramToken, settings.telegramChatId, msg);
          }
        }
      }

      // 2. Laporan berkala otomatis Telegram (Mingguan / Bulanan)
      const schedule = settings.telegramSummarySchedule;
      if (
        schedule &&
        schedule !== 'off' &&
        settings.telegramEnabled &&
        navigator.onLine &&
        settings.telegramToken &&
        settings.telegramChatId &&
        mutations.length > 0
      ) {
        const periodKey = getSummaryPeriodKey(schedule);
        if (getLastSummaryPeriodSent() !== periodKey) {
          markSummaryPeriodSent(periodKey);
          const reportMsg = buildTelegramSummaryReport(mutations, settings, schedule);
          const ok = await sendTelegramNotification(
            settings.telegramToken,
            settings.telegramChatId,
            reportMsg
          );
          if (ok) {
            toast.success(
              `Laporan ${schedule === 'weekly' ? 'mingguan' : 'bulanan'} otomatis terkirim ke Telegram.`
            );
          }
        }
      }
    };

    checkSchedules();
    const timer = setInterval(checkSchedules, 30000);
    return () => clearInterval(timer);
  }, [
    settings?.reminderEnabled,
    settings?.reminderTime,
    settings?.reminderTelegramEnabled,
    settings?.telegramSummarySchedule,
    settings?.telegramEnabled,
    settings?.telegramToken,
    settings?.telegramChatId,
    settings?.lowThreshold,
    mutations,
    lastRecord,
  ]);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-slate-800">
        <Loader2 className="h-10 w-10 text-indigo-600 animate-spin mb-4" />
        <h2 className="text-lg font-bold font-display tracking-wide">Memuat Token.ku...</h2>
        <p className="text-xs text-slate-400 mt-1">Menginisialisasi sistem...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-100 flex flex-col font-sans transition-colors duration-300 overflow-x-hidden w-full relative">
      <Toaster position="top-center" />
      
      
      <header className="bg-white/80 dark:bg-slate-900/80 backdrop-blur-md border-b border-slate-100 dark:border-slate-800/80 sticky top-0 z-40 py-3.5 px-4 sm:px-6 transition-colors duration-300">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-3.5">
          {/* Logo & Status Badge */}
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 shrink-0 bg-gradient-to-br from-amber-400 to-amber-600 rounded-xl flex items-center justify-center shadow-md shadow-amber-500/20">
              <Zap className="h-5 w-5 text-white fill-white" />
            </div>
            <div className="flex flex-col">
              <h1 className="text-xl font-black tracking-tight font-display text-slate-900 dark:text-white flex items-center gap-2">
                Token.ku
                {isCloudflareProxy && (
                  <span className="text-[10px] font-bold text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-950/40 px-1.5 py-0.5 rounded-md capitalize tracking-wider flex items-center gap-1 border border-orange-200/40 dark:border-orange-900/40">
                    <Cloud className="h-3 w-3 text-orange-500" />
                    CF
                  </span>
                )}
              </h1>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Monitoring kWh Listrik
              </span>
            </div>
          </div>

          {/* Controls (Database & Sync Queue status + Theme Toggle) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleManualSync}
              disabled={isSyncing}
              title={
                !hasSupabaseConfig
                  ? 'Mode Lokal (Klik untuk atur Supabase)'
                  : !isOnline
                    ? `Offline${pendingSyncCount > 0 ? ` • ${pendingSyncCount} data menunggu sinkronisasi` : ''}`
                    : pendingSyncCount > 0
                      ? `${pendingSyncCount} data menunggu sync — Klik untuk Sync Sekarang`
                      : 'Cloud Tersinkron — Klik untuk Sync Ulang'
              }
              className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold border flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-70 ${
                !hasSupabaseConfig
                  ? 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700'
                  : !isOnline
                    ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900/60 text-amber-700 dark:text-amber-300'
                    : pendingSyncCount > 0
                      ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50'
                      : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50'
              }`}
            >
              {isSyncing ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : !hasSupabaseConfig ? (
                <Database className="h-3.5 w-3.5" />
              ) : !isOnline ? (
                <CloudOff className="h-3.5 w-3.5" />
              ) : (
                <Cloud className="h-3.5 w-3.5" />
              )}
              <span>
                {!hasSupabaseConfig
                  ? 'Lokal'
                  : isSyncing
                    ? 'Sync...'
                    : !isOnline
                      ? 'Offline'
                      : pendingSyncCount > 0
                        ? 'Antrean'
                        : 'Cloud'}
              </span>
              {hasSupabaseConfig && pendingSyncCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px] font-extrabold leading-tight">
                  {pendingSyncCount}
                </span>
              )}
            </button>

            <button
              onClick={toggleTheme}
              title={settings?.theme === 'dark' ? "Ubah ke Mode Terang" : "Ubah ke Mode Gelap"}
              className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              {settings?.theme === 'dark' ? (
                <Sun className="h-4 w-4 text-amber-400" />
              ) : (
                <Moon className="h-4 w-4 text-indigo-600" />
              )}
            </button>
          </div>
        </div>
      </header>
      
      {dataLoading && (
        <div className="w-full h-1 bg-indigo-100 dark:bg-slate-800 overflow-hidden relative">
          <div className="h-full bg-indigo-600 w-1/3 rounded-full animate-[loading_1.5s_infinite_ease-in-out]" style={{
            animationName: 'shimmer',
            animationDuration: '1.5s',
            animationIterationCount: 'infinite'
          }} />
        </div>
      )}
      
      <main className="flex-1 max-w-5xl w-full mx-auto p-4 sm:p-6 pb-24 space-y-6">
        {!isOnline && hasSupabaseConfig && (
          <div className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 rounded-2xl flex items-center justify-between gap-3 text-xs font-medium">
            <div className="flex items-center gap-3">
              <CloudOff className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <strong>Mode Offline aktif.</strong>{' '}
                {pendingSyncCount > 0
                  ? `${pendingSyncCount} perubahan tersimpan di antrean lokal dan akan otomatis dikirim ke Supabase saat online.`
                  : 'Data ditampilkan dari cache lokal. Pencatatan baru akan otomatis disinkronkan saat koneksi tersedia.'}
              </div>
            </div>
          </div>
        )}

        {isOnline && hasSupabaseConfig && pendingSyncCount > 0 && (
          <div className="p-3.5 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900/70 text-indigo-900 dark:text-indigo-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2.5">
              <RefreshCw className={`h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400 ${isSyncing ? 'animate-spin' : ''}`} />
              <span>
                Terdapat <strong>{pendingSyncCount} perubahan lokal</strong> yang menunggu sinkronisasi ke Supabase Cloud.
              </span>
            </div>
            <button
              type="button"
              onClick={handleManualSync}
              disabled={isSyncing}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold rounded-xl text-[11px] transition-colors cursor-pointer self-start sm:self-auto shrink-0"
            >
              {isSyncing ? 'Menyinkronkan...' : 'Sync Sekarang'}
            </button>
          </div>
        )}

        {showDailyReminderBanner && activeTab !== 'input' && (
          <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/60 text-emerald-900 dark:text-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2.5">
              <Bell className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>
                <strong>Pengingat Harian:</strong> Anda belum mencatat sisa kWh hari ini (jadwal pengingat pukul {settings?.reminderTime || '20:00'}).
              </span>
            </div>
            <div className="flex items-center gap-2 self-end sm:self-auto">
              <button
                type="button"
                onClick={() => setActiveTab('input')}
                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-[11px] transition-colors cursor-pointer"
              >
                Catat Sekarang
              </button>
              <button
                type="button"
                onClick={() => setReminderDismissed(true)}
                className="p-1 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/40 rounded-lg cursor-pointer"
                title="Tutup pengingat hari ini"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
        

        
        <AnimatePresence mode="wait">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -15 }}
            transition={{ duration: 0.2 }}
            className="outline-none"
          >
            {activeTab === 'dashboard' && (
              <Dashboard 
                mutations={mutations} 
                lowThreshold={settings?.lowThreshold || 15.0} 
                kwhTariff={settings?.kwhTariff || 1444.7} 
                activeTab="dashboard"
                onOpenPredictionTab={() => setActiveTab('prediction')}
                telegramEnabled={Boolean(settings?.telegramEnabled && settings?.telegramToken && settings?.telegramChatId)}
                onSendTelegramSummary={handleSendTelegramSummary}
                isSendingSummary={isSendingSummary}
              />
            )}
            {activeTab === 'prediction' && (
              <Dashboard 
                mutations={mutations} 
                lowThreshold={settings?.lowThreshold || 15.0} 
                kwhTariff={settings?.kwhTariff || 1444.7} 
                activeTab="prediction"
              />
            )}
            {activeTab === 'input' && (
              <ManualInput 
                lastRecord={lastRecord} 
                onSubmit={handleAddMutation} 
                isLoading={isSaving} 
              />
            )}
            {activeTab === 'history' && (
              <HistoryTable 
                mutations={mutations} 
                onDelete={handleDeleteMutation}
                onCleanDuplicates={handleCleanDuplicates}
                isCleaning={isSaving}
                kwhTariff={settings?.kwhTariff || 1444.7}
                isOnline={isOnline}
                hasSupabaseConfig={hasSupabaseConfig}
                pendingSyncCount={pendingSyncCount}
                pendingAddTimestamps={pendingAddTimestamps}
                lastSyncedAt={lastSyncedAt}
                isSyncing={isSyncing}
                onManualSync={handleManualSync}
              />
            )}
            {activeTab === 'settings' && settings && (
              <SettingsPanel 
                settings={settings} 
                onSave={handleSaveSettings}
                onAutoSaveLocal={handleAutoSaveLocal} 
                onSeedSampleData={handleSeedSampleData}
                onMirrorAllToSupabase={handleMirrorAllToSupabase}
                isLoading={isSaving}
                onSendTelegramSummary={handleSendTelegramSummary}
                isSendingSummary={isSendingSummary}
                lastRecord={lastRecord}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </main>
      
      {/* Bottom Navigation Bar */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800 py-2.5 px-4 transition-colors duration-300">
        <div className="max-w-md mx-auto flex items-center justify-around gap-1">
          <button
            onClick={() => setActiveTab('dashboard')}
            title="Dashboard"
            className={`p-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center ${
              activeTab === 'dashboard'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <LayoutDashboard className="h-5 w-5" />
          </button>

          <button
            onClick={() => setActiveTab('prediction')}
            title="Prediksi"
            className={`p-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center ${
              activeTab === 'prediction'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <TrendingUp className="h-5 w-5" />
          </button>

          <button
            onClick={() => setActiveTab('input')}
            title="Catat kWh"
            className={`p-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center ${
              activeTab === 'input'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Plus className="h-5 w-5" />
          </button>

          <button
            onClick={() => setActiveTab('history')}
            title="Riwayat"
            className={`p-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center ${
              activeTab === 'history'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <History className="h-5 w-5" />
          </button>

          <button
            onClick={() => setActiveTab('settings')}
            title="Pengaturan"
            className={`p-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center ${
              activeTab === 'settings'
                ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <SettingsIcon className="h-5 w-5" />
          </button>
        </div>
      </nav>
      
      <AnimatePresence>
        {showSupabaseErrorModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowSupabaseErrorModal(false)}
              className="absolute inset-0 bg-slate-950/60 backdrop-blur-xs"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              transition={{ type: 'spring', duration: 0.4 }}
              className="relative w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-100 dark:border-slate-800 rounded-2xl shadow-2xl p-6 overflow-hidden max-h-[90vh] flex flex-col z-10"
            >
              <button
                onClick={() => setShowSupabaseErrorModal(false)}
                className="absolute right-4 top-4 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
              <div className="flex items-start gap-4 mb-4">
                <div className="p-3 bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 rounded-xl shrink-0">
                  <AlertTriangle className="h-6 w-6" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-white tracking-tight">
                    Tabel <code className="px-1.5 py-0.5 bg-slate-100 dark:bg-slate-800 rounded text-rose-600 dark:text-rose-400 font-mono text-sm">token_settings</code> Belum Ada di Supabase!
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                    Aplikasi berhasil menyimpan konfigurasi <strong>secara lokal di browser Anda</strong>. Namun, sinkronisasi cloud pengaturan gagal karena tabel konfigurasi belum dibuat di Supabase Anda.
                  </p>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto space-y-4 pr-1">
                <div className="bg-slate-50 dark:bg-slate-950/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 space-y-1">
                  <span className="font-bold text-slate-800 dark:text-slate-200">💡 Cara Mengatasi:</span>
                  <p>Buka dashboard <strong>Supabase</strong> Anda, pilih <strong>SQL Editor</strong>, dan jalankan perintah SQL berikut untuk membuat tabel tersebut:</p>
                </div>
                <div className="relative">
                  <pre className="p-3 bg-slate-950 text-slate-200 rounded-xl overflow-x-auto text-[10px] font-mono leading-normal max-h-52 border border-slate-800/80 select-all">
{`-- Buat Tabel Konfigurasi Aplikasi (Settings)
create table if not exists public.token_settings (
  id text primary key,
  telegram_token text,
  telegram_chat_id text,
  low_threshold numeric(10,2) not null default 15.0,
  kwh_tariff numeric(10,2) not null default 1444.7,
  telegram_enabled boolean not null default true,
  theme text not null default 'light',
  supabase_url text,
  supabase_anon_key text
);

-- Aktifkan Row Level Security (RLS) jika dibutuhkan
alter table public.token_settings enable row level security;

-- Buat policy agar Anon Key dapat membaca & menulis data
create policy "Allow all users to read and insert"
on public.token_settings for all
using (true)
with check (true);`}
                  </pre>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(`create table if not exists public.token_settings (
  id text primary key,
  telegram_token text,
  telegram_chat_id text,
  low_threshold numeric(10,2) not null default 15.0,
  kwh_tariff numeric(10,2) not null default 1444.7,
  telegram_enabled boolean not null default true,
  theme text not null default 'light',
  supabase_url text,
  supabase_anon_key text
);
alter table public.token_settings enable row level security;
create policy "Allow all users to read and insert"
on public.token_settings for all
using (true)
with check (true);`);
                      toast.success('Perintah SQL berhasil disalin!');
                    }}
                    className="absolute right-2.5 top-2.5 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-300 font-semibold rounded-lg border border-slate-700 transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <Copy className="h-3 w-3" />
                    Salin Perintah SQL
                  </button>
                </div>
              </div>
              <div className="mt-5 pt-4 border-t border-slate-100 dark:border-slate-800/60 flex items-center justify-end gap-3 shrink-0">
                <button
                  onClick={() => setShowSupabaseErrorModal(false)}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold transition-all shadow-sm shadow-indigo-100 dark:shadow-none cursor-pointer"
                >
                  Selesai & Tutup
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
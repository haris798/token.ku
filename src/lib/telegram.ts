import { AppSettings, MutationRecord } from '../types';

/**
 * Sends a notification message to a Telegram chat using a Telegram Bot.
 */
export async function sendTelegramNotification(
  token: string,
  chatId: string,
  message: string
): Promise<boolean> {
  if (!token || !chatId) {
    console.warn('Telegram token or chat ID is missing. Cannot send alert.');
    return false;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'Markdown',
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Failed to send Telegram notification:', errText);
      return false;
    }

    return true;
  } catch (error) {
    console.error('Error sending Telegram notification:', error);
    return false;
  }
}

function formatRupiahSimple(num: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Math.round(num));
}

export function buildTelegramSummaryReport(
  mutations: MutationRecord[],
  settings: AppSettings,
  period: 'weekly' | 'monthly'
): string {
  const kwhTariff = settings.kwhTariff || 1444.7;
  const sorted = [...mutations].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
  const latest = sorted[sorted.length - 1] ?? null;
  const currentKwh = latest ? latest.remainingKwh : 0;

  const now = new Date();
  let periodLabel = '';
  let periodRecords: MutationRecord[] = [];

  if (period === 'weekly') {
    const sevenDaysAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
    periodLabel = 'Laporan Mingguan (7 Hari Terakhir)';
    periodRecords = sorted.filter((m) => new Date(m.timestamp).getTime() >= sevenDaysAgo);
  } else {
    const targetYM = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const monthName = now.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
    periodLabel = `Laporan Bulanan (${monthName})`;
    periodRecords = sorted.filter((m) => {
      const d = new Date(m.timestamp);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === targetYM;
    });
  }

  const consumptionKwh = periodRecords
    .filter((m) => m.type === 'consumption' || m.mutation < 0)
    .reduce((sum, m) => sum + Math.abs(m.mutation), 0);

  const topupKwh = periodRecords
    .filter((m) => m.type === 'topup' || m.mutation > 0)
    .reduce((sum, m) => sum + Math.max(0, m.mutation), 0);

  // Compute daily rate (prefer period rate if available, fallback to overall)
  const periodDays = period === 'weekly' ? 7 : Math.max(1, now.getDate());
  let dailyAvg = consumptionKwh > 0 ? consumptionKwh / periodDays : 0;

  if (dailyAvg <= 0 && sorted.length > 0) {
    const allConsumption = sorted
      .filter((m) => m.type === 'consumption' || m.mutation < 0)
      .reduce((sum, m) => sum + Math.abs(m.mutation), 0);
    const spanDays = Math.max(
      1,
      Math.ceil((now.getTime() - new Date(sorted[0].timestamp).getTime()) / (24 * 60 * 60 * 1000))
    );
    dailyAvg = allConsumption / spanDays;
  }

  let depletionLine = 'Belum cukup data prediksi';
  if (currentKwh <= 0 && latest) {
    depletionLine = '0 hari (Saldo habis!)';
  } else if (dailyAvg > 0 && currentKwh > 0) {
    const daysLeft = currentKwh / dailyAvg;
    const estDate = new Date(now.getTime() + daysLeft * 24 * 60 * 60 * 1000).toLocaleDateString(
      'id-ID',
      { day: 'numeric', month: 'short', year: 'numeric' }
    );
    depletionLine = `~${daysLeft.toFixed(1)} hari (${estDate})`;
  }

  const statusEmoji = currentKwh <= settings.lowThreshold ? '⚠️' : '✅';

  return [
    `📊 *Token.ku - ${periodLabel}*`,
    '',
    `${statusEmoji} *Sisa Saldo Saat Ini:* ${currentKwh.toFixed(2)} kWh (≈ ${formatRupiahSimple(currentKwh * kwhTariff)})`,
    `⚡ *Total Pemakaian:* ${consumptionKwh.toFixed(2)} kWh (≈ ${formatRupiahSimple(consumptionKwh * kwhTariff)})`,
    `➕ *Total Isi Token:* +${topupKwh.toFixed(2)} kWh`,
    `📈 *Rata-rata Harian:* ${dailyAvg.toFixed(2)} kWh/hari (≈ ${formatRupiahSimple(dailyAvg * kwhTariff)}/hari)`,
    `⏳ *Estimasi Bertahan:* ${depletionLine}`,
    `📝 *Jumlah Pencatatan:* ${periodRecords.length} catatan`,
    '',
    `_Dikirim pada ${now.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })}_`,
  ].join('\n');
}

export function buildTelegramReminderMessage(
  lastRecord: MutationRecord | null,
  lowThreshold: number
): string {
  const lastText = lastRecord
    ? `${lastRecord.remainingKwh.toFixed(2)} kWh (${new Date(lastRecord.timestamp).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })})`
    : 'Belum ada catatan';

  return [
    `⏰ *Pengingat Catat Meteran Token.ku*`,
    '',
    `Hari ini Anda belum mencatat sisa kWh meteran listrik.`,
    `🔋 *Catatan Terakhir:* ${lastText}`,
    `📉 *Ambang Batas Rendah:* ${lowThreshold.toFixed(1)} kWh`,
    '',
    `Yuk catat sisa kWh hari ini agar grafik dan prediksi habis token tetap akurat!`,
  ].join('\n');
}


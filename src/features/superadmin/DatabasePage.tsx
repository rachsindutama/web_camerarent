import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArchiveRestore,
  CheckCircle2,
  Database,
  Download,
  FileJson,
  HardDriveDownload,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/hooks/useI18n';
import {
  ALL_COLLECTION_NAMES,
  DATABASE_COLLECTIONS,
  downloadBackupJson,
  exportDatabaseBackup,
  fetchDatabaseInventory,
  MASTER_AND_OPERATIONAL_NAMES,
  OPERATIONAL_COLLECTION_NAMES,
  parseAndValidateBackupJson,
  resetDatabaseCollections,
  restoreDatabaseBackup,
  summarizeBackupSnapshot,
  type DatabaseBackupSnapshot,
  type DatabaseCollectionName,
  type DatabaseGroup,
  type DatabaseOperationProgress,
} from '@/lib/databaseBackup';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const GROUP_LABELS: Record<DatabaseGroup, { en: string; id: string }> = {
  operational: { en: 'Operational & Transactions', id: 'Data Operasional & Transaksi' },
  master: { en: 'Catalog & Branch Master', id: 'Katalog & Master Cabang' },
  system: { en: 'System & Accounts', id: 'Sistem & Akun' },
};

export function DatabasePage() {
  const { userProfile } = useAuth();
  const { tx, lang } = useI18n();
  const queryClient = useQueryClient();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [activeTab, setActiveTab] = useState<'backup' | 'restore' | 'reset'>('backup');
  const [progress, setProgress] = useState<DatabaseOperationProgress | null>(null);

  // Backup state
  const [exporting, setExporting] = useState(false);
  const [lastBackupFile, setLastBackupFile] = useState<string | null>(null);

  // Restore state
  const [restoreSnapshot, setRestoreSnapshot] = useState<DatabaseBackupSnapshot | null>(null);
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restoreSelected, setRestoreSelected] = useState<Set<DatabaseCollectionName>>(new Set());
  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('replace');
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const [restoring, setRestoring] = useState(false);

  // Reset state
  const [resetSelected, setResetSelected] = useState<Set<DatabaseCollectionName>>(
    () => new Set(OPERATIONAL_COLLECTION_NAMES)
  );
  const [resetUnitsToAvailable, setResetUnitsToAvailable] = useState(true);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [autoBackupBeforeReset, setAutoBackupBeforeReset] = useState(true);
  const [resetConfirmText, setResetConfirmText] = useState('');
  const [resetting, setResetting] = useState(false);

  const isBusy = exporting || restoring || resetting;

  const {
    data: inventory,
    isLoading: loadingInventory,
    isFetching: refreshingInventory,
    refetch: refetchInventory,
  } = useQuery({
    queryKey: ['superadmin-database-inventory'],
    enabled: userProfile?.role === 'superadmin',
    queryFn: fetchDatabaseInventory,
  });

  const restoreSummary = useMemo(
    () => (restoreSnapshot ? summarizeBackupSnapshot(restoreSnapshot) : null),
    [restoreSnapshot]
  );

  const invalidateAllPlatformQueries = async () => {
    await queryClient.invalidateQueries();
    await refetchInventory();
  };

  const handleDownloadBackup = async () => {
    if (!userProfile || isBusy) return;
    setExporting(true);
    setProgress(null);
    try {
      const snapshot = await exportDatabaseBackup(
        {
          uid: userProfile.uid,
          email: userProfile.email,
          displayName: userProfile.displayName,
        },
        setProgress
      );
      const filename = downloadBackupJson(snapshot);
      setLastBackupFile(filename);
      toast.success(
        tx(
          `Full database backup downloaded (${filename}).`,
          `Backup database lengkap berhasil diunduh (${filename}).`
        )
      );
    } catch (error) {
      console.error('Export database backup error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to export database backup.', 'Gagal mengekspor backup database.')
      );
    } finally {
      setExporting(false);
      setProgress(null);
    }
  };

  const handleBackupFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseAndValidateBackupJson(text);
      const summary = summarizeBackupSnapshot(parsed);
      setRestoreSnapshot(parsed);
      setRestoreFileName(file.name);
      setRestoreSelected(new Set(summary.presentCollections));
      setRestoreConfirmText('');
      toast.success(
        tx(
          `Loaded ${file.name} (${summary.totalDocs} documents ready).`,
          `File ${file.name} valid (${summary.totalDocs} dokumen siap dipulihkan).`
        )
      );
    } catch (error) {
      console.error('Parse backup JSON error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Invalid backup JSON file.', 'File JSON backup tidak valid.')
      );
    } finally {
      e.target.value = '';
    }
  };

  const toggleRestoreCollection = (name: DatabaseCollectionName) => {
    setRestoreSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleResetCollection = (name: DatabaseCollectionName) => {
    setResetSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleExecuteRestore = async () => {
    if (!userProfile || !restoreSnapshot || restoreSelected.size === 0) return;
    if (restoreConfirmText.trim().toUpperCase() !== 'RESTORE') return;

    setRestoring(true);
    setProgress(null);
    try {
      const { restoredCount, clearedCount } = await restoreDatabaseBackup(
        restoreSnapshot,
        {
          mode: restoreMode,
          selectedCollections: Array.from(restoreSelected),
          protectedUid: userProfile.uid,
        },
        setProgress
      );
      await invalidateAllPlatformQueries();
      setRestoreDialogOpen(false);
      setRestoreConfirmText('');
      toast.success(
        restoreMode === 'replace'
          ? tx(
              `Database restored: ${restoredCount} documents written (${clearedCount} old records replaced).`,
              `Restore selesai: ${restoredCount} dokumen ditulis (${clearedCount} data lama diganti).`
            )
          : tx(
              `Database merged: ${restoredCount} documents upserted.`,
              `Restore (merge) selesai: ${restoredCount} dokumen diperbarui.`
            )
      );
    } catch (error) {
      console.error('Restore database error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to restore database.', 'Gagal memulihkan database.')
      );
    } finally {
      setRestoring(false);
      setProgress(null);
    }
  };

  const handleExecuteReset = async () => {
    if (!userProfile || resetSelected.size === 0) return;
    if (resetConfirmText.trim().toUpperCase() !== 'RESET DATABASE') return;

    setResetting(true);
    setProgress(null);
    try {
      if (autoBackupBeforeReset) {
        const snapshot = await exportDatabaseBackup(
          {
            uid: userProfile.uid,
            email: userProfile.email,
            displayName: userProfile.displayName,
          },
          setProgress
        );
        const filename = downloadBackupJson(snapshot);
        setLastBackupFile(filename);
      }

      const { deletedCount, resetUnitsCount } = await resetDatabaseCollections(
        {
          selectedCollections: Array.from(resetSelected),
          resetEquipmentUnitsToAvailable: resetUnitsToAvailable,
          protectedUid: userProfile.uid,
        },
        setProgress
      );
      await invalidateAllPlatformQueries();
      setResetDialogOpen(false);
      setResetConfirmText('');
      toast.success(
        resetUnitsCount > 0
          ? tx(
              `Database reset complete: ${deletedCount} documents removed and ${resetUnitsCount} serial units reset to available.`,
              `Reset selesai: ${deletedCount} dokumen dihapus & ${resetUnitsCount} unit SN dikembalikan ke available.`
            )
          : tx(
              `Database reset complete: ${deletedCount} documents removed.`,
              `Reset selesai: ${deletedCount} dokumen berhasil dihapus.`
            )
      );
    } catch (error) {
      console.error('Reset database error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to reset database.', 'Gagal mereset database.')
      );
    } finally {
      setResetting(false);
      setProgress(null);
    }
  };

  const formattedExportedAt = restoreSnapshot
    ? new Date(restoreSnapshot.exportedAt).toLocaleString(lang === 'id' ? 'id-ID' : 'en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '';

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-zinc-950">
            {tx('Database Backup, Restore & Reset', 'Backup, Restore & Reset Database')}
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            {tx(
              'Superadmin disaster recovery console: export full Firestore snapshots, restore from JSON backups, or safely reset operational/staging data.',
              'Konsol pemulihan bencana Superadmin: ekspor snapshot Firestore lengkap, pulihkan dari file JSON, atau reset data transaksi/staging dengan aman.'
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isBusy || refreshingInventory}
            onClick={() => void refetchInventory()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshingInventory ? 'animate-spin' : ''}`}
              strokeWidth={1.5}
            />
            {tx('Refresh Counts', 'Perbarui Jumlah')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={isBusy}
            onClick={() => void handleDownloadBackup()}
          >
            <HardDriveDownload className="h-3.5 w-3.5" strokeWidth={1.5} />
            {exporting
              ? tx('Exporting...', 'Mengekspor...')
              : tx('Download Full Backup (.json)', 'Unduh Backup Lengkap (.json)')}
          </Button>
        </div>
      </div>

      {/* Progress Banner */}
      {progress ? (
        <div className="rounded-md border border-zinc-300 bg-zinc-50 px-4 py-3 text-xs">
          <div className="flex items-center justify-between font-mono text-[11px] text-zinc-700">
            <span>{progress.label}</span>
            <span>
              {progress.current} / {progress.total}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-200">
            <div
              className="h-full bg-zinc-900 transition-all"
              style={{
                width: `${progress.total > 0 ? Math.min(100, Math.round((progress.current / progress.total) * 100)) : 0}%`,
              }}
            />
          </div>
        </div>
      ) : null}

      {/* Live Firestore Inventory Summary */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {(['operational', 'master', 'system'] as DatabaseGroup[]).map((group) => {
          const groupCollections = DATABASE_COLLECTIONS.filter((c) => c.group === group);
          const groupTotal = groupCollections.reduce(
            (sum, c) =>
              sum +
              (inventory?.counts[c.name] ?? 0) +
              (c.name === 'chats' ? inventory?.chatMessagesCount ?? 0 : 0),
            0
          );

          return (
            <Card key={group} className="shadow-none">
              <CardHeader className="border-b border-zinc-100 pb-2.5">
                <div className="flex items-center justify-between">
                  <CardTitle className="font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    {tx(GROUP_LABELS[group].en, GROUP_LABELS[group].id)}
                  </CardTitle>
                  <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-800">
                    {loadingInventory ? '...' : `${groupTotal} docs`}
                  </span>
                </div>
              </CardHeader>
              <CardContent className="space-y-1.5 pt-3 text-xs">
                {groupCollections.map((meta) => {
                  const count = inventory?.counts[meta.name] ?? 0;
                  return (
                    <div
                      key={meta.name}
                      className="flex items-center justify-between gap-2 text-[11.5px]"
                    >
                      <span className="truncate text-zinc-700">
                        {tx(meta.labelEn, meta.labelId)}
                        {meta.name === 'chats' && (inventory?.chatMessagesCount ?? 0) > 0 ? (
                          <span className="ml-1 font-mono text-[10px] text-zinc-400">
                            (+{inventory?.chatMessagesCount} msg)
                          </span>
                        ) : null}
                      </span>
                      <span className="font-mono font-semibold text-zinc-950">
                        {loadingInventory ? '—' : count}
                      </span>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Main Action Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as 'backup' | 'restore' | 'reset')}
      >
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="backup" className="gap-1.5 text-xs">
            <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
            {tx('Backup Snapshot', 'Backup Database')}
          </TabsTrigger>
          <TabsTrigger value="restore" className="gap-1.5 text-xs">
            <ArchiveRestore className="h-3.5 w-3.5" strokeWidth={1.5} />
            {tx('Restore from JSON', 'Restore dari JSON')}
          </TabsTrigger>
          <TabsTrigger
            value="reset"
            className="gap-1.5 text-xs text-red-700 data-[state=active]:text-red-700"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            {tx('Reset Database', 'Reset Database')}
          </TabsTrigger>
        </TabsList>

        {/* TAB 1: BACKUP */}
        <TabsContent value="backup" className="mt-4">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <FileJson className="h-4 w-4 text-zinc-600" strokeWidth={1.5} />
                {tx(
                  'Full Lossless Firestore Snapshot (.json)',
                  'Snapshot Lengkap Firestore Tanpa Hilang Tipe Data (.json)'
                )}
              </CardTitle>
              <CardDescription className="text-xs">
                {tx(
                  `Exports all ${ALL_COLLECTION_NAMES.length} collections (${inventory?.totalDocs ?? 0} total documents including nested chat messages) while preserving Firestore Timestamp precision.`,
                  `Mengekspor seluruh ${ALL_COLLECTION_NAMES.length} koleksi (total ${inventory?.totalDocs ?? 0} dokumen termasuk subkoleksi pesan chat) dengan presisi Firestore Timestamp terjaga.`
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-xs">
              <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-zinc-700">
                <p className="font-medium text-zinc-900">
                  {tx('What is included in the backup file:', 'Isi snapshot backup:')}
                </p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11.5px] text-zinc-600">
                  <li>
                    {tx(
                      'Operational data: bookings, installment receipts, Cash Flow ledger, availability slots, unit locks, damage reports, and chat threads + messages.',
                      'Data operasional: booking, riwayat bukti transfer, Buku Kas (transactions), slot jadwal, kunci unit SN, laporan kerusakan, dan chat + pesan.'
                    )}
                  </li>
                  <li>
                    {tx(
                      'Catalog & branches: tenants, gear catalog, serialized units, kit bundles, and branch staff.',
                      'Katalog & cabang: cabang/tenant, katalog alat, nomor seri unit fisik, paket kit, dan data staff.'
                    )}
                  </li>
                  <li>
                    {tx(
                      'System & accounts: platform SEO/tier settings and registered user/admin profiles.',
                      'Sistem & akun: pengaturan SEO/tier platform serta profil penyewa/admin.'
                    )}
                  </li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                {lastBackupFile ? (
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-emerald-700">
                    <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    {tx('Last downloaded:', 'Terakhir diunduh:')} {lastBackupFile}
                  </span>
                ) : (
                  <span className="text-[11px] text-zinc-400">
                    {tx(
                      'Recommended before performing major edits or database resets.',
                      'Disarankan unduh backup sebelum melakukan perubahan besar atau reset database.'
                    )}
                  </span>
                )}
                <Button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleDownloadBackup()}
                >
                  <HardDriveDownload className="h-4 w-4" strokeWidth={1.5} />
                  {exporting
                    ? tx('Exporting Snapshot...', 'Mengekspor Snapshot...')
                    : tx('Download Full Backup (.json)', 'Unduh Backup Lengkap (.json)')}
                </Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 2: RESTORE */}
        <TabsContent value="restore" className="mt-4 space-y-4">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Upload className="h-4 w-4 text-zinc-600" strokeWidth={1.5} />
                {tx('Upload CameraRent Backup File (.json)', 'Unggah File Backup CameraRent (.json)')}
              </CardTitle>
              <CardDescription className="text-xs">
                {tx(
                  'Inspect collections inside a backup file before choosing Merge (upsert) or Clean Replace.',
                  'Periksa isi file backup terlebih dahulu sebelum memilih metode Merge (gabung) atau Clean Replace (ganti bersih).'
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-xs">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => void handleBackupFileSelected(e)}
              />

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileJson className="h-4 w-4" strokeWidth={1.5} />
                  {tx('Choose Backup .json File', 'Pilih File Backup .json')}
                </Button>
                {restoreFileName ? (
                  <span className="font-mono text-[11px] text-zinc-700">{restoreFileName}</span>
                ) : (
                  <span className="text-[11px] text-zinc-400">
                    {tx('No backup file selected yet.', 'Belum ada file backup dipilih.')}
                  </span>
                )}
              </div>

              {restoreSnapshot && restoreSummary ? (
                <div className="space-y-4 rounded-md border border-zinc-200 bg-zinc-50/70 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 pb-3">
                    <div>
                      <p className="font-semibold text-zinc-950">
                        {tx('Snapshot Preview', 'Pratinjau Snapshot')} — {restoreSummary.totalDocs}{' '}
                        {tx('documents', 'dokumen')}
                      </p>
                      <p className="mt-0.5 font-mono text-[10.5px] text-zinc-500">
                        {tx('Exported:', 'Diekspor:')} {formattedExportedAt} ·{' '}
                        {restoreSnapshot.exportedBy.email ?? restoreSnapshot.exportedBy.uid}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRestoreSelected(new Set(restoreSummary.presentCollections))}
                        className="rounded border border-zinc-200 bg-white px-2 py-1 text-[11px] text-zinc-700 hover:border-zinc-400"
                      >
                        {tx('Select All', 'Pilih Semua')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setRestoreSelected(new Set())}
                        className="rounded border border-zinc-200 bg-white px-2 py-1 text-[11px] text-zinc-700 hover:border-zinc-400"
                      >
                        {tx('Clear', 'Kosongkan')}
                      </button>
                    </div>
                  </div>

                  {/* Selectable Collections from Backup */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {DATABASE_COLLECTIONS.map((meta) => {
                      const docCount = restoreSummary.counts[meta.name] ?? 0;
                      const isPresent = restoreSummary.presentCollections.includes(meta.name);
                      const checked = restoreSelected.has(meta.name);
                      return (
                        <label
                          key={meta.name}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded border px-2.5 py-2 text-[11.5px] transition-colors ${
                            !isPresent
                              ? 'cursor-not-allowed border-zinc-200 bg-zinc-100/60 text-zinc-400'
                              : checked
                                ? 'border-zinc-900 bg-white text-zinc-950'
                                : 'border-zinc-200 bg-white/70 text-zinc-600'
                          }`}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <input
                              type="checkbox"
                              disabled={!isPresent}
                              checked={checked}
                              onChange={() => toggleRestoreCollection(meta.name)}
                              className="h-3.5 w-3.5 accent-zinc-900"
                            />
                            <span className="truncate font-medium">
                              {tx(meta.labelEn, meta.labelId)}
                            </span>
                          </span>
                          <span className="font-mono text-[10.5px] text-zinc-500">
                            {docCount}
                            {meta.name === 'chats' && restoreSummary.chatMessagesCount > 0
                              ? `+${restoreSummary.chatMessagesCount}`
                              : ''}
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  {/* Restore Mode */}
                  <div className="space-y-2 border-t border-zinc-200 pt-3">
                    <Label className="text-xs font-semibold">
                      {tx('Restore Mode', 'Mode Pemulihan')}
                    </Label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label
                        className={`flex cursor-pointer items-start gap-2.5 rounded border p-3 ${
                          restoreMode === 'replace'
                            ? 'border-zinc-900 bg-white'
                            : 'border-zinc-200 bg-white/60'
                        }`}
                      >
                        <input
                          type="radio"
                          name="restoreMode"
                          checked={restoreMode === 'replace'}
                          onChange={() => setRestoreMode('replace')}
                          className="mt-0.5 accent-zinc-900"
                        />
                        <div>
                          <p className="font-medium text-zinc-950">
                            {tx('Clean Replace (Recommended)', 'Clean Replace (Direkomendasikan)')}
                          </p>
                          <p className="mt-0.5 text-[11px] text-zinc-500">
                            {tx(
                              'Deletes existing records in selected collections before restoring the snapshot (exact point-in-time state).',
                              'Menghapus data saat ini di koleksi terpilih lalu memulihkan persis sesuai snapshot.'
                            )}
                          </p>
                        </div>
                      </label>

                      <label
                        className={`flex cursor-pointer items-start gap-2.5 rounded border p-3 ${
                          restoreMode === 'merge'
                            ? 'border-zinc-900 bg-white'
                            : 'border-zinc-200 bg-white/60'
                        }`}
                      >
                        <input
                          type="radio"
                          name="restoreMode"
                          checked={restoreMode === 'merge'}
                          onChange={() => setRestoreMode('merge')}
                          className="mt-0.5 accent-zinc-900"
                        />
                        <div>
                          <p className="font-medium text-zinc-950">
                            {tx('Merge / Upsert', 'Merge / Gabung')}
                          </p>
                          <p className="mt-0.5 text-[11px] text-zinc-500">
                            {tx(
                              'Overwrites matching document IDs from backup while keeping newer documents created afterward.',
                              'Menimpa dokumen dengan ID yang sama dari backup tanpa menghapus dokumen baru yang dibuat setelahnya.'
                            )}
                          </p>
                        </div>
                      </label>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <Button
                      type="button"
                      disabled={isBusy || restoreSelected.size === 0}
                      onClick={() => {
                        setRestoreConfirmText('');
                        setRestoreDialogOpen(true);
                      }}
                    >
                      <ArchiveRestore className="h-4 w-4" strokeWidth={1.5} />
                      {tx(
                        `Restore ${restoreSelected.size} Collection(s)`,
                        `Pulihkan ${restoreSelected.size} Koleksi`
                      )}
                    </Button>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 3: RESET DATABASE */}
        <TabsContent value="reset" className="mt-4">
          <Card className="border-red-200 shadow-none">
            <CardHeader className="border-b border-red-100 bg-red-50/40">
              <CardTitle className="flex items-center gap-2 text-sm text-red-900">
                <ShieldAlert className="h-4 w-4 text-red-600" strokeWidth={1.75} />
                {tx('Danger Zone — Selective & Factory Reset', 'Zona Berbahaya — Reset Data Database')}
              </CardTitle>
              <CardDescription className="text-xs text-red-800/80">
                {tx(
                  'Permanently deletes documents from the selected collections. Your active Superadmin profile is always preserved so you never lose access.',
                  'Menghapus dokumen secara permanen dari koleksi yang dipilih. Profil Superadmin Anda yang sedang login selalu dilindungi agar tidak terkunci.'
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 pt-4 text-xs">
              {/* Presets */}
              <div className="space-y-1.5">
                <Label>{tx('Quick Reset Presets', 'Preset Reset Cepat')}</Label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setResetSelected(new Set(OPERATIONAL_COLLECTION_NAMES));
                      setResetUnitsToAvailable(true);
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {tx(
                      'Reset Operational Data (Keep Catalog & Users)',
                      'Reset Data Operasional (Simpan Katalog & Akun)'
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setResetSelected(new Set(MASTER_AND_OPERATIONAL_NAMES));
                      setResetUnitsToAvailable(false);
                    }}
                  >
                    {tx(
                      'Reset Catalog & Operational (Keep Settings & Users)',
                      'Reset Katalog & Operasional (Simpan Settings & Akun)'
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                    onClick={() => {
                      setResetSelected(new Set(ALL_COLLECTION_NAMES));
                      setResetUnitsToAvailable(false);
                    }}
                  >
                    {tx('Factory Reset All Collections', 'Factory Reset Semua Koleksi')}
                  </Button>
                </div>
              </div>

              {/* Collection Checkboxes */}
              <div className="space-y-1.5">
                <Label>{tx('Collections to Wipe', 'Koleksi yang Akan Dihapus')}</Label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {DATABASE_COLLECTIONS.map((meta) => {
                    const checked = resetSelected.has(meta.name);
                    const count = inventory?.counts[meta.name] ?? 0;
                    return (
                      <label
                        key={meta.name}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded border px-2.5 py-2 text-[11.5px] transition-colors ${
                          checked
                            ? 'border-red-400 bg-red-50/50 text-red-950'
                            : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300'
                        }`}
                      >
                        <span className="flex items-center gap-2 truncate">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleResetCollection(meta.name)}
                            className="h-3.5 w-3.5 accent-red-600"
                          />
                          <span className="truncate font-medium">
                            {tx(meta.labelEn, meta.labelId)}
                          </span>
                        </span>
                        <span className="font-mono text-[10.5px] text-zinc-500">{count}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Unit status helper toggle */}
              {!resetSelected.has('equipment_units') ? (
                <label className="flex cursor-pointer items-center gap-2.5 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={resetUnitsToAvailable}
                    onChange={(e) => setResetUnitsToAvailable(e.target.checked)}
                    className="h-4 w-4 accent-zinc-900"
                  />
                  <div>
                    <p className="font-medium text-zinc-900">
                      {tx(
                        'Reset all physical units (SN) back to Available & Good condition',
                        'Kembalikan semua unit fisik (SN) ke status Available & kondisi Baik'
                      )}
                    </p>
                    <p className="text-[11px] text-zinc-500">
                      {tx(
                        'Ensures no gear remains stuck as rented or maintenance after bookings are cleared.',
                        'Memastikan tidak ada unit SN yang tertinggal di status rented atau maintenance setelah booking dihapus.'
                      )}
                    </p>
                  </div>
                </label>
              ) : null}

              <div className="flex items-center justify-between gap-3 border-t border-zinc-200 pt-3">
                <p className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                  <Database className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.5} />
                  {tx(
                    `${resetSelected.size} collection(s) targeted for reset.`,
                    `${resetSelected.size} koleksi dipilih untuk direset.`
                  )}
                </p>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={isBusy || resetSelected.size === 0}
                  onClick={() => {
                    setResetConfirmText('');
                    setResetDialogOpen(true);
                  }}
                >
                  <Trash2 className="h-4 w-4" strokeWidth={1.5} />
                  {tx('Reset Selected Collections', 'Reset Koleksi Terpilih')}
                </Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Restore Confirmation Dialog */}
      <Dialog
        open={restoreDialogOpen}
        onOpenChange={(o) => !o && !restoring && setRestoreDialogOpen(false)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{tx('Confirm Database Restore', 'Konfirmasi Restore Database')}</DialogTitle>
            <DialogDescription>
              {restoreMode === 'replace'
                ? tx(
                    `Clean Replace will wipe existing data in ${restoreSelected.size} selected collection(s) and restore from ${restoreFileName}.`,
                    `Mode Clean Replace akan menghapus data saat ini di ${restoreSelected.size} koleksi terpilih dan memulihkan dari ${restoreFileName}.`
                  )
                : tx(
                    `Merge will upsert documents from ${restoreFileName} into ${restoreSelected.size} selected collection(s).`,
                    `Mode Merge akan menggabungkan dokumen dari ${restoreFileName} ke ${restoreSelected.size} koleksi terpilih.`
                  )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-xs">
            <Label>
              {tx('Type RESTORE to confirm', 'Ketik RESTORE untuk konfirmasi')}
            </Label>
            <Input
              className="font-mono"
              placeholder="RESTORE"
              value={restoreConfirmText}
              onChange={(e) => setRestoreConfirmText(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={restoring}
              onClick={() => setRestoreDialogOpen(false)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              type="button"
              disabled={restoring || restoreConfirmText.trim().toUpperCase() !== 'RESTORE'}
              onClick={() => void handleExecuteRestore()}
            >
              {restoring ? tx('Restoring...', 'Memulihkan...') : tx('Confirm Restore', 'Jalankan Restore')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Destructive Reset Confirmation Dialog */}
      <Dialog
        open={resetDialogOpen}
        onOpenChange={(o) => !o && !resetting && setResetDialogOpen(false)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-700">
              <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />
              {tx('Confirm Database Reset', 'Konfirmasi Reset Database')}
            </DialogTitle>
            <DialogDescription>
              {tx(
                `This permanently deletes records from ${resetSelected.size} collection(s). This action cannot be undone without a backup.`,
                `Tindakan ini menghapus data secara permanen dari ${resetSelected.size} koleksi. Data tidak dapat dikembalikan tanpa file backup.`
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-xs">
            <label className="flex cursor-pointer items-center gap-2 rounded border border-zinc-200 bg-zinc-50 px-3 py-2">
              <input
                type="checkbox"
                checked={autoBackupBeforeReset}
                onChange={(e) => setAutoBackupBeforeReset(e.target.checked)}
                className="h-4 w-4 accent-zinc-900"
              />
              <span className="font-medium text-zinc-900">
                {tx(
                  'Auto-download full backup (.json) before resetting',
                  'Otomatis unduh backup lengkap (.json) sebelum mereset'
                )}
              </span>
            </label>

            <div className="space-y-1">
              <Label>
                {tx(
                  'Type RESET DATABASE to confirm',
                  'Ketik RESET DATABASE untuk konfirmasi'
                )}
              </Label>
              <Input
                className="font-mono"
                placeholder="RESET DATABASE"
                value={resetConfirmText}
                onChange={(e) => setResetConfirmText(e.target.value)}
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={resetting}
              onClick={() => setResetDialogOpen(false)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={resetting || resetConfirmText.trim().toUpperCase() !== 'RESET DATABASE'}
              onClick={() => void handleExecuteReset()}
            >
              {resetting
                ? tx('Resetting...', 'Mereset...')
                : tx('Confirm Reset', 'Jalankan Reset')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}


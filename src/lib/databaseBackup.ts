import {
  collection,
  doc,
  getCountFromServer,
  getDocs,
  Timestamp,
  writeBatch,
  type DocumentReference,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';

export type DatabaseGroup = 'operational' | 'master' | 'system';

export type DatabaseCollectionName =
  | 'bookings'
  | 'transactions'
  | 'availability_slots'
  | 'unit_locks'
  | 'damage_reports'
  | 'chats'
  | 'tenants'
  | 'equipment'
  | 'equipment_units'
  | 'bundles'
  | 'tenant_staff'
  | 'platform_settings'
  | 'users';

export interface DatabaseCollectionMeta {
  name: DatabaseCollectionName;
  group: DatabaseGroup;
  labelEn: string;
  labelId: string;
  descriptionEn: string;
  descriptionId: string;
  hasSubcollections?: boolean;
}

export const DATABASE_COLLECTIONS: DatabaseCollectionMeta[] = [
  {
    name: 'bookings',
    group: 'operational',
    labelEn: 'Bookings & Invoices',
    labelId: 'Booking & Invoice',
    descriptionEn: 'All rental reservations, split payments, and QC checklists.',
    descriptionId: 'Semua pesanan sewa, termin pembayaran, dan checklist QC.',
  },
  {
    name: 'transactions',
    group: 'operational',
    labelEn: 'Cash Flow Ledger',
    labelId: 'Buku Kas & Transaksi',
    descriptionEn: 'Operating income, deposit liabilities, refunds, fines, and expenses.',
    descriptionId: 'Pendapatan, liabilitas deposit, refund, denda, dan pengeluaran.',
  },
  {
    name: 'availability_slots',
    group: 'operational',
    labelEn: 'Availability Slots',
    labelId: 'Slot Ketersediaan',
    descriptionEn: 'Date locks synced with active reservations.',
    descriptionId: 'Penguncian tanggal jadwal unit untuk booking aktif.',
  },
  {
    name: 'unit_locks',
    group: 'operational',
    labelEn: 'Serial Unit Locks',
    labelId: 'Kunci Transaksi Unit SN',
    descriptionEn: 'Concurrency locks per physical serial-numbered unit.',
    descriptionId: 'Dokumen lock per unit SN agar tidak double booking.',
  },
  {
    name: 'damage_reports',
    group: 'operational',
    labelEn: 'Damage Reports',
    labelId: 'Laporan Kerusakan',
    descriptionEn: 'Post-rental equipment damage assessments and deductions.',
    descriptionId: 'Penilaian kerusakan alat pasca-sewa dan potongan deposit.',
  },
  {
    name: 'chats',
    group: 'operational',
    labelEn: 'Client Chat Threads',
    labelId: 'Riwayat Chat Klien',
    descriptionEn: 'Support threads including nested message history.',
    descriptionId: 'Thread chat dukungan beserta seluruh subkoleksi pesan.',
    hasSubcollections: true,
  },
  {
    name: 'tenants',
    group: 'master',
    labelEn: 'Branches / Tenants',
    labelId: 'Cabang Rental',
    descriptionEn: 'Branch locations, delivery rates, bank details, and grace hours.',
    descriptionId: 'Lokasi cabang, tarif antar-jemput, rekening, dan jam tenggang.',
  },
  {
    name: 'equipment',
    group: 'master',
    labelEn: 'Equipment Catalog',
    labelId: 'Katalog Alat',
    descriptionEn: 'Master camera, lens, lighting, and gear models.',
    descriptionId: 'Master produk kamera, lensa, lighting, dan aksesoris.',
  },
  {
    name: 'equipment_units',
    group: 'master',
    labelEn: 'Physical Units (SN)',
    labelId: 'Unit Fisik (Nomor Seri)',
    descriptionEn: 'Individual serialized inventory units and current statuses.',
    descriptionId: 'Inventaris nomor seri fisik dan status ketersediaan.',
  },
  {
    name: 'bundles',
    group: 'master',
    labelEn: 'Production Kits',
    labelId: 'Paket Kit Produksi',
    descriptionEn: 'Curated package discounts and bundled gear selections.',
    descriptionId: 'Paket bundle produksi dengan harga diskon khusus.',
  },
  {
    name: 'tenant_staff',
    group: 'master',
    labelEn: 'Branch Staff & Couriers',
    labelId: 'Staff & Kurir Cabang',
    descriptionEn: 'Assigned couriers, technicians, and branch operations staff.',
    descriptionId: 'Daftar kurir, teknisi, dan staf operasional cabang.',
  },
  {
    name: 'platform_settings',
    group: 'system',
    labelEn: 'Platform Settings & SEO',
    labelId: 'Pengaturan Platform & SEO',
    descriptionEn: 'Global branding, membership tiers, OpenGraph SEO, and defaults.',
    descriptionId: 'Branding global, tier member, SEO OpenGraph, dan aturan default.',
  },
  {
    name: 'users',
    group: 'system',
    labelEn: 'User & Admin Accounts',
    labelId: 'Akun Penyewa & Admin',
    descriptionEn: 'Profiles, roles, KYC data, and membership tiers (active session stays protected).',
    descriptionId: 'Profil, role, data KYC, dan tier member (akun Anda tetap aman).',
  },
];

export const OPERATIONAL_COLLECTION_NAMES: DatabaseCollectionName[] = DATABASE_COLLECTIONS.filter(
  (c) => c.group === 'operational'
).map((c) => c.name);

export const MASTER_AND_OPERATIONAL_NAMES: DatabaseCollectionName[] = DATABASE_COLLECTIONS.filter(
  (c) => c.group === 'operational' || c.group === 'master'
).map((c) => c.name);

export const ALL_COLLECTION_NAMES: DatabaseCollectionName[] = DATABASE_COLLECTIONS.map(
  (c) => c.name
);

export interface SerializedTimestamp {
  __firestoreType: 'timestamp';
  seconds: number;
  nanoseconds: number;
}

export interface SerializedDoc {
  id: string;
  data: Record<string, unknown>;
}

export interface SerializedChatThreadDoc extends SerializedDoc {
  messages?: SerializedDoc[];
}

export interface DatabaseBackupSnapshot {
  schemaVersion: 1;
  app: 'camerarent';
  exportedAt: string;
  exportedBy: {
    uid: string;
    email?: string;
    displayName?: string;
  };
  collections: Partial<Record<DatabaseCollectionName, SerializedDoc[]>>;
  chatMessages?: Record<string, SerializedDoc[]>;
}

export interface DatabaseInventorySummary {
  counts: Record<DatabaseCollectionName, number>;
  chatMessagesCount: number;
  totalDocs: number;
}

export interface DatabaseOperationProgress {
  current: number;
  total: number;
  label: string;
}

export type ProgressCallback = (progress: DatabaseOperationProgress) => void;

const FIRESTORE_BATCH_LIMIT = 400;

function isTimestampLike(value: unknown): value is {
  seconds: number;
  nanoseconds: number;
  toMillis?: () => number;
} {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.seconds === 'number' &&
    typeof candidate.nanoseconds === 'number' &&
    (value instanceof Timestamp || typeof candidate.toMillis === 'function')
  );
}

function isSerializedTimestamp(value: unknown): value is SerializedTimestamp {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.__firestoreType === 'timestamp' &&
    typeof candidate.seconds === 'number' &&
    typeof candidate.nanoseconds === 'number'
  );
}

export function serializeFirestoreValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isTimestampLike(value)) {
    return {
      __firestoreType: 'timestamp',
      seconds: value.seconds,
      nanoseconds: value.nanoseconds,
    } satisfies SerializedTimestamp;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    const seconds = Math.floor(ms / 1000);
    const nanoseconds = (ms - seconds * 1000) * 1_000_000;
    return {
      __firestoreType: 'timestamp',
      seconds,
      nanoseconds,
    } satisfies SerializedTimestamp;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeFirestoreValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = serializeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

export function deserializeFirestoreValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isSerializedTimestamp(value)) {
    return new Timestamp(value.seconds, value.nanoseconds);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deserializeFirestoreValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = deserializeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

export function parseAndValidateBackupJson(rawText: string): DatabaseBackupSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('File JSON tidak valid atau rusak.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Struktur file backup tidak valid.');
  }
  const obj = parsed as Partial<DatabaseBackupSnapshot>;
  if (obj.app !== 'camerarent' || obj.schemaVersion !== 1 || !obj.collections || typeof obj.collections !== 'object') {
    throw new Error('File bukan snapshot backup CameraRent versi 1 yang valid.');
  }

  for (const name of ALL_COLLECTION_NAMES) {
    const docs = obj.collections[name];
    if (docs !== undefined && !Array.isArray(docs)) {
      throw new Error(`Format koleksi "${name}" tidak valid pada file backup.`);
    }
  }

  return {
    schemaVersion: 1,
    app: 'camerarent',
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    exportedBy:
      obj.exportedBy && typeof obj.exportedBy === 'object'
        ? obj.exportedBy
        : { uid: 'unknown' },
    collections: obj.collections,
    chatMessages: obj.chatMessages && typeof obj.chatMessages === 'object' ? obj.chatMessages : {},
  };
}

export function summarizeBackupSnapshot(snapshot: DatabaseBackupSnapshot): {
  counts: Record<DatabaseCollectionName, number>;
  presentCollections: DatabaseCollectionName[];
  chatMessagesCount: number;
  totalDocs: number;
} {
  const counts = {} as Record<DatabaseCollectionName, number>;
  const presentCollections: DatabaseCollectionName[] = [];
  let totalDocs = 0;

  for (const meta of DATABASE_COLLECTIONS) {
    const list = snapshot.collections[meta.name];
    const len = Array.isArray(list) ? list.length : 0;
    counts[meta.name] = len;
    totalDocs += len;
    if (Array.isArray(list)) {
      presentCollections.push(meta.name);
    }
  }

  let chatMessagesCount = 0;
  if (snapshot.chatMessages) {
    for (const msgs of Object.values(snapshot.chatMessages)) {
      if (Array.isArray(msgs)) {
        chatMessagesCount += msgs.length;
      }
    }
  }
  totalDocs += chatMessagesCount;

  return { counts, presentCollections, chatMessagesCount, totalDocs };
}

type BatchMutation =
  | { type: 'delete'; ref: DocumentReference }
  | { type: 'set'; ref: DocumentReference; data: Record<string, unknown>; merge?: boolean };

async function commitBatchedMutations(
  mutations: BatchMutation[],
  label: string,
  onProgress?: ProgressCallback
): Promise<void> {
  if (!db || mutations.length === 0) return;
  for (let i = 0; i < mutations.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = mutations.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === 'delete') {
        batch.delete(op.ref);
      } else if (op.merge) {
        batch.set(op.ref, op.data, { merge: true });
      } else {
        batch.set(op.ref, op.data);
      }
    }
    await batch.commit();
    onProgress?.({
      current: Math.min(i + chunk.length, mutations.length),
      total: mutations.length,
      label,
    });
  }
}

export async function fetchDatabaseInventory(): Promise<DatabaseInventorySummary> {
  if (!db) throw new Error('Firestore not initialized');
  const firestore = db;

  const counts = {} as Record<DatabaseCollectionName, number>;
  let totalDocs = 0;

  const entries = await Promise.all(
    ALL_COLLECTION_NAMES.map(async (name) => {
      const snap = await getCountFromServer(collection(firestore, name));
      return [name, snap.data().count] as const;
    })
  );

  for (const [name, count] of entries) {
    counts[name] = count;
    totalDocs += count;
  }

  let chatMessagesCount = 0;
  if (counts.chats > 0) {
    const chatsSnap = await getDocs(collection(firestore, 'chats'));
    const msgCounts = await Promise.all(
      chatsSnap.docs.map(async (chatDoc) => {
        const msgCountSnap = await getCountFromServer(
          collection(firestore, 'chats', chatDoc.id, 'messages')
        );
        return msgCountSnap.data().count;
      })
    );
    chatMessagesCount = msgCounts.reduce((acc, n) => acc + n, 0);
  }
  totalDocs += chatMessagesCount;

  return { counts, chatMessagesCount, totalDocs };
}

export async function exportDatabaseBackup(
  exportedBy: DatabaseBackupSnapshot['exportedBy'],
  onProgress?: ProgressCallback
): Promise<DatabaseBackupSnapshot> {
  if (!db) throw new Error('Firestore not initialized');
  const firestore = db;

  const collectionsData: Partial<Record<DatabaseCollectionName, SerializedDoc[]>> = {};
  const chatMessages: Record<string, SerializedDoc[]> = {};

  for (let i = 0; i < ALL_COLLECTION_NAMES.length; i += 1) {
    const colName = ALL_COLLECTION_NAMES[i];
    onProgress?.({
      current: i + 1,
      total: ALL_COLLECTION_NAMES.length + 1,
      label: colName,
    });
    const snap = await getDocs(collection(firestore, colName));
    collectionsData[colName] = snap.docs.map((d) => ({
      id: d.id,
      data: serializeFirestoreValue(d.data()) as Record<string, unknown>,
    }));
  }

  const chatDocs = collectionsData.chats ?? [];
  onProgress?.({
    current: ALL_COLLECTION_NAMES.length + 1,
    total: ALL_COLLECTION_NAMES.length + 1,
    label: 'chats/messages',
  });

  for (const chatDoc of chatDocs) {
    const msgSnap = await getDocs(collection(firestore, 'chats', chatDoc.id, 'messages'));
    if (!msgSnap.empty) {
      chatMessages[chatDoc.id] = msgSnap.docs.map((m) => ({
        id: m.id,
        data: serializeFirestoreValue(m.data()) as Record<string, unknown>,
      }));
    }
  }

  return {
    schemaVersion: 1,
    app: 'camerarent',
    exportedAt: new Date().toISOString(),
    exportedBy,
    collections: collectionsData,
    chatMessages,
  };
}

export function downloadBackupJson(snapshot: DatabaseBackupSnapshot): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const filename = `camerarent-backup-${stamp}.json`;

  const json = JSON.stringify(snapshot, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return filename;
}

async function collectCollectionDeleteMutations(
  colNames: DatabaseCollectionName[],
  protectedUid?: string
): Promise<BatchMutation[]> {
  if (!db) throw new Error('Firestore not initialized');
  const firestore = db;
  const mutations: BatchMutation[] = [];

  for (const colName of colNames) {
    const snap = await getDocs(collection(firestore, colName));
    if (colName === 'chats') {
      for (const chatDoc of snap.docs) {
        const msgSnap = await getDocs(collection(firestore, 'chats', chatDoc.id, 'messages'));
        msgSnap.docs.forEach((m) => mutations.push({ type: 'delete', ref: m.ref }));
        mutations.push({ type: 'delete', ref: chatDoc.ref });
      }
      continue;
    }

    for (const d of snap.docs) {
      if (colName === 'users' && protectedUid && d.id === protectedUid) {
        continue;
      }
      mutations.push({ type: 'delete', ref: d.ref });
    }
  }

  return mutations;
}

export async function resetDatabaseCollections(
  params: {
    selectedCollections: DatabaseCollectionName[];
    resetEquipmentUnitsToAvailable?: boolean;
    protectedUid: string;
  },
  onProgress?: ProgressCallback
): Promise<{ deletedCount: number; resetUnitsCount: number }> {
  if (!db) throw new Error('Firestore not initialized');
  const firestore = db;

  const uniqueCollections = Array.from(new Set(params.selectedCollections));
  const deleteMutations = await collectCollectionDeleteMutations(
    uniqueCollections,
    params.protectedUid
  );
  await commitBatchedMutations(deleteMutations, 'Deleting documents', onProgress);

  let resetUnitsCount = 0;
  if (
    params.resetEquipmentUnitsToAvailable &&
    !uniqueCollections.includes('equipment_units')
  ) {
    const unitsSnap = await getDocs(collection(firestore, 'equipment_units'));
    const unitMutations: BatchMutation[] = unitsSnap.docs.map((d) => ({
      type: 'set',
      ref: d.ref,
      merge: true,
      data: {
        status: 'available',
        condition: 'good',
        lastCheckedAt: Timestamp.now(),
      },
    }));
    await commitBatchedMutations(unitMutations, 'Resetting equipment units', onProgress);
    resetUnitsCount = unitMutations.length;
  }

  return { deletedCount: deleteMutations.length, resetUnitsCount };
}

export async function restoreDatabaseBackup(
  snapshot: DatabaseBackupSnapshot,
  params: {
    mode: 'merge' | 'replace';
    selectedCollections: DatabaseCollectionName[];
    protectedUid: string;
  },
  onProgress?: ProgressCallback
): Promise<{ restoredCount: number; clearedCount: number }> {
  if (!db) throw new Error('Firestore not initialized');
  const firestore = db;

  const uniqueCollections = Array.from(new Set(params.selectedCollections));
  let clearedCount = 0;

  if (params.mode === 'replace') {
    const deleteMutations = await collectCollectionDeleteMutations(
      uniqueCollections,
      params.protectedUid
    );
    await commitBatchedMutations(deleteMutations, 'Clearing existing records', onProgress);
    clearedCount = deleteMutations.length;
  }

  const writeMutations: BatchMutation[] = [];

  for (const colName of uniqueCollections) {
    const docs = snapshot.collections[colName];
    if (!Array.isArray(docs)) continue;

    for (const item of docs) {
      if (!item || typeof item.id !== 'string' || !item.data || typeof item.data !== 'object') {
        continue;
      }
      const restoredData = deserializeFirestoreValue(item.data) as Record<string, unknown>;
      if (colName === 'users' && item.id === params.protectedUid) {
        restoredData.role = 'superadmin';
        restoredData.isBlacklisted = false;
      }
      writeMutations.push({
        type: 'set',
        ref: doc(firestore, colName, item.id),
        data: restoredData,
        merge: params.mode === 'merge',
      });
    }

    if (colName === 'chats' && snapshot.chatMessages) {
      for (const [chatId, msgs] of Object.entries(snapshot.chatMessages)) {
        if (!Array.isArray(msgs)) continue;
        for (const msg of msgs) {
          if (!msg || typeof msg.id !== 'string' || !msg.data || typeof msg.data !== 'object') {
            continue;
          }
          writeMutations.push({
            type: 'set',
            ref: doc(firestore, 'chats', chatId, 'messages', msg.id),
            data: deserializeFirestoreValue(msg.data) as Record<string, unknown>,
            merge: params.mode === 'merge',
          });
        }
      }
    }
  }

  await commitBatchedMutations(writeMutations, 'Restoring documents', onProgress);

  return { restoredCount: writeMutations.length, clearedCount };
}


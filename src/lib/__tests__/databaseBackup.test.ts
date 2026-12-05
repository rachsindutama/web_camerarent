import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import {
  deserializeFirestoreValue,
  parseAndValidateBackupJson,
  serializeFirestoreValue,
  summarizeBackupSnapshot,
} from '@/lib/databaseBackup';

describe('databaseBackup serialization & validation', () => {
  it('losslessly round-trips nested Timestamps, arrays, nulls, and strips undefined keys', () => {
    const start = Timestamp.fromDate(new Date('2026-12-05T10:30:15.250Z'));
    const paidAt = new Timestamp(1796480000, 123000000);

    const input = {
      invoiceNumber: 'INV/202612/6003',
      startDate: start,
      paidAt,
      optionalMissing: undefined,
      deliveryCoordinates: { lat: -7.23386, lng: 112.74982 },
      payments: [
        {
          id: 'pay-1',
          amount: 2_842_250,
          uploadedAt: start,
          verifiedAt: paidAt,
        },
      ],
      preRentalChecklist: {
        notes: 'Sensor clean',
        confirmedByUserAt: null,
      },
    };

    const encoded = serializeFirestoreValue(input);
    const jsonRoundTrip = JSON.parse(JSON.stringify(encoded));
    const decoded = deserializeFirestoreValue(jsonRoundTrip) as Record<string, unknown>;

    expect('optionalMissing' in decoded).toBe(false);
    expect(decoded.startDate).toBeInstanceOf(Timestamp);
    expect((decoded.startDate as Timestamp).toMillis()).toBe(start.toMillis());
    expect((decoded.paidAt as Timestamp).seconds).toBe(1796480000);
    expect((decoded.paidAt as Timestamp).nanoseconds).toBe(123000000);

    const decodedPayments = decoded.payments as Array<Record<string, unknown>>;
    expect(decodedPayments[0].uploadedAt).toBeInstanceOf(Timestamp);
    expect((decodedPayments[0].verifiedAt as Timestamp).seconds).toBe(1796480000);
    expect((decoded.preRentalChecklist as Record<string, unknown>).confirmedByUserAt).toBeNull();
  });

  it('validates and summarizes CameraRent backup JSON snapshots', () => {
    const rawValid = JSON.stringify({
      schemaVersion: 1,
      app: 'camerarent',
      exportedAt: '2026-12-05T14:00:00.000Z',
      exportedBy: { uid: 'super-1', email: 'admin@camerarent.id' },
      collections: {
        bookings: [{ id: 'b1', data: { invoiceNumber: 'INV/202612/6003' } }],
        tenants: [{ id: 't1', data: { name: 'Surabaya' } }],
        chats: [{ id: 't1_u1', data: { lastMessage: 'Halo' } }],
      },
      chatMessages: {
        t1_u1: [
          { id: 'm1', data: { text: 'Halo' } },
          { id: 'm2', data: { text: 'Siap kak' } },
        ],
      },
    });

    const parsed = parseAndValidateBackupJson(rawValid);
    const summary = summarizeBackupSnapshot(parsed);
    expect(summary.counts.bookings).toBe(1);
    expect(summary.counts.tenants).toBe(1);
    expect(summary.counts.chats).toBe(1);
    expect(summary.chatMessagesCount).toBe(2);
    expect(summary.totalDocs).toBe(5);
    expect(summary.presentCollections).toEqual(['bookings', 'chats', 'tenants']);
  });

  it('rejects malformed JSON or non-CameraRent backup files', () => {
    expect(() => parseAndValidateBackupJson('{not valid json')).toThrow();
    expect(() =>
      parseAndValidateBackupJson(JSON.stringify({ app: 'other-app', schemaVersion: 1, collections: {} }))
    ).toThrow();
  });
});


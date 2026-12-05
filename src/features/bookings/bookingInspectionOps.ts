import { addDoc, collection, doc, Timestamp, updateDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { syncAvailabilitySlotStatus } from '@/lib/availability';
import { getBookingPaymentSummary, resolveBookingPaymentMethod } from '@/lib/bookingPayments';
import { calculateOverdueFine } from '@/hooks/useOverdueCalc';
import type { Booking, DamageReport, Tenant, Transaction } from '@/types/schema';

export interface DamageReportUnitEntry {
  unitId: string;
  severity: DamageReport['severity'];
  description: string;
  repairCost: number;
}

export async function savePreRentalChecklistOp(
  booking: Booking,
  params: { notes: string; photos: string[]; dispatchActiveRent: boolean }
): Promise<void> {
  if (!db) throw new Error('Firestore not initialized');

  if (params.dispatchActiveRent) {
    const summary = getBookingPaymentSummary(booking);
    if (summary.verifiedAmount <= 0 && !summary.isBaseFullyPaid) {
      throw new Error(
        'Tidak dapat menyerahkan unit: belum ada pembayaran (DP/lunas) yang terverifikasi.'
      );
    }
  }

  await updateDoc(doc(db, 'bookings', booking.id), {
    preRentalChecklist: {
      photos: params.photos,
      notes: params.notes.trim(),
      confirmedByUserAt: booking.preRentalChecklist?.confirmedByUserAt ?? null,
    },
    ...(params.dispatchActiveRent
      ? { bookingStatus: 'active_rent', dispatchedAt: Timestamp.now() }
      : {}),
  });

  if (params.dispatchActiveRent) {
    await syncAvailabilitySlotStatus(booking.id, 'active_rent');
    for (const item of booking.items) {
      await updateDoc(doc(db, 'equipment_units', item.unitId), {
        status: 'rented',
        lastCheckedAt: Timestamp.now(),
      });
    }
  }
}

export async function applyOverdueFineOp(
  booking: Booking,
  fineAmount: number,
  verifiedByUid: string,
  paymentMethod?: Transaction['paymentMethod']
): Promise<void> {
  if (!db) throw new Error('Firestore not initialized');
  const resolvedMethod = paymentMethod ?? resolveBookingPaymentMethod(booking);

  await updateDoc(doc(db, 'bookings', booking.id), {
    bookingStatus: 'overdue',
    overdueFine: fineAmount,
    totalAmount:
      booking.subtotal + booking.deliveryFee + booking.deposit + fineAmount + booking.damageFine,
  });
  await syncAvailabilitySlotStatus(booking.id, 'overdue');

  if (fineAmount > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'overdue_fine',
      category: 'revenue',
      amount: fineAmount,
      paymentMethod: resolvedMethod,
      notes: `Overdue fine assessed for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }
}

export async function completeCleanReturnOp(
  booking: Booking,
  bookingTenant: Tenant,
  verifiedByUid: string,
  paymentMethod?: Transaction['paymentMethod']
): Promise<{ finalOverdueFine: number; netDepositRefund: number }> {
  if (!db) throw new Error('Firestore not initialized');
  const resolvedMethod = paymentMethod ?? resolveBookingPaymentMethod(booking);

  const summary = getBookingPaymentSummary(booking);
  if (!summary.isBaseFullyPaid || summary.baseRemainingAmount > 0) {
    throw new Error(
      `Tidak dapat menyelesaikan pesanan: sisa tagihan Rp ${summary.baseRemainingAmount.toLocaleString('id-ID')} belum lunas.`
    );
  }

  const now = new Date();
  const overdueCalc = calculateOverdueFine(booking, bookingTenant, now);
  const newlyAssessedOverdue =
    overdueCalc.isOverdue && booking.overdueFine === 0 ? overdueCalc.estimatedFine : 0;
  const finalOverdueFine = Math.max(booking.overdueFine, newlyAssessedOverdue);

  const paidDeposit = Math.min(
    booking.deposit,
    Math.max(0, summary.verifiedAmount - (booking.subtotal + booking.deliveryFee))
  );
  const deductedForOverdue = Math.min(finalOverdueFine, paidDeposit);
  const extraOverdueDue = Math.max(0, finalOverdueFine - paidDeposit);
  const netDepositRefund = Math.max(0, paidDeposit - deductedForOverdue);

  const returnNote =
    finalOverdueFine > 0
      ? `Dikembalikan terlambat (${overdueCalc.billableLateHours} jam lewat grace period) — denda overdue Rp ${finalOverdueFine.toLocaleString('id-ID')} (potong deposit Rp ${deductedForOverdue.toLocaleString('id-ID')}, refund sisa Rp ${netDepositRefund.toLocaleString('id-ID')}).`
      : 'Clean return verified — unit kembali tepat waktu dalam kondisi baik & deposit direfund penuh.';

  await updateDoc(doc(db, 'bookings', booking.id), {
    bookingStatus: 'completed',
    paymentStatus: netDepositRefund > 0 ? 'refunded' : 'paid',
    overdueFine: finalOverdueFine,
    totalAmount:
      booking.subtotal +
      booking.deliveryFee +
      booking.deposit +
      booking.damageFine +
      extraOverdueDue,
    returnedAt: Timestamp.fromDate(now),
    returnNotes: returnNote,
  });
  await syncAvailabilitySlotStatus(booking.id, 'completed');

  for (const item of booking.items) {
    await updateDoc(doc(db, 'equipment_units', item.unitId), {
      status: 'available',
      lastCheckedAt: Timestamp.now(),
    });
  }

  if (newlyAssessedOverdue > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'overdue_fine',
      category: 'revenue',
      amount: newlyAssessedOverdue,
      paymentMethod: resolvedMethod,
      notes: `Auto overdue fine on return (${overdueCalc.billableLateHours}h late) for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  if (deductedForOverdue > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: deductedForOverdue,
      paymentMethod: resolvedMethod,
      notes: `Deposit applied to overdue fine (${booking.invoiceNumber})`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  if (netDepositRefund > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: netDepositRefund,
      paymentMethod: resolvedMethod,
      notes:
        deductedForOverdue > 0
          ? `Remaining deposit refund after overdue deduction (${booking.invoiceNumber})`
          : `Clean return deposit refund for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  return { finalOverdueFine, netDepositRefund };
}

export async function cancelBookingOp(
  booking: Booking,
  params: {
    refundPolicy: 'full_refund' | 'forfeit' | 'custom';
    customRefundAmount?: number;
    reason?: string;
    paymentMethod?: Transaction['paymentMethod'];
  },
  verifiedByUid: string
): Promise<{ verifiedAmount: number; totalRefunded: number }> {
  if (!db) throw new Error('Firestore not initialized');
  const resolvedMethod = params.paymentMethod ?? resolveBookingPaymentMethod(booking);

  const summary = getBookingPaymentSummary(booking);
  const verifiedAmount = summary.verifiedAmount;
  const depositPortionCovered = Math.min(
    booking.deposit,
    Math.max(0, verifiedAmount - (booking.subtotal + booking.deliveryFee))
  );

  let totalRefunded = 0;
  if (verifiedAmount > 0) {
    if (params.refundPolicy === 'full_refund') {
      totalRefunded = verifiedAmount;
    } else if (params.refundPolicy === 'custom') {
      totalRefunded = Math.min(verifiedAmount, Math.max(0, Number(params.customRefundAmount) || 0));
    }
  }

  const depositRefunded = Math.min(depositPortionCovered, totalRefunded);
  const rentalRefunded = Math.max(0, totalRefunded - depositRefunded);
  const depositForfeited = Math.max(0, depositPortionCovered - depositRefunded);

  const reasonText = params.reason?.trim() ? ` — ${params.reason.trim()}` : '';
  const cancelNote =
    verifiedAmount > 0
      ? `Booking dibatalkan${reasonText}. Dana terverifikasi Rp ${verifiedAmount.toLocaleString('id-ID')}: dikembalikan Rp ${totalRefunded.toLocaleString('id-ID')}, ditahan/hangus Rp ${(verifiedAmount - totalRefunded).toLocaleString('id-ID')}.`
      : `Booking dibatalkan${reasonText}.`;

  await updateDoc(doc(db, 'bookings', booking.id), {
    bookingStatus: 'cancelled',
    ...(totalRefunded > 0 ? { paymentStatus: 'refunded' as const } : {}),
    cancelledAt: Timestamp.now(),
    returnNotes: cancelNote,
  });

  await syncAvailabilitySlotStatus(
    booking.id,
    'cancelled',
    booking.items.map((i) => i.unitId)
  );

  const nowTs = Timestamp.now();

  if (depositRefunded > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: depositRefunded,
      paymentMethod: resolvedMethod,
      notes: `Cancellation deposit refund for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: nowTs,
    });
  }

  if (depositForfeited > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: depositForfeited,
      paymentMethod: resolvedMethod,
      notes: `Deposit liability cleared (forfeited on cancellation) for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: nowTs,
    });
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'rental_income',
      category: 'revenue',
      amount: depositForfeited,
      paymentMethod: resolvedMethod,
      notes: `Forfeited deposit on cancelled booking ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: nowTs,
    });
  }

  if (rentalRefunded > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'operational_expense',
      category: 'expense',
      amount: rentalRefunded,
      paymentMethod: resolvedMethod,
      notes: `Cancellation rental refund for ${booking.invoiceNumber}${reasonText}`,
      verifiedBy: verifiedByUid,
      createdAt: nowTs,
    });
  }

  return { verifiedAmount, totalRefunded };
}

export async function submitDamageReportOp(
  booking: Booking,
  bookingTenant: Tenant | null,
  params: {
    entries: DamageReportUnitEntry[];
    evidencePhotos: string[];
    includeOverdueFine?: boolean;
    paymentMethod?: Transaction['paymentMethod'];
  },
  verifiedByUid: string
): Promise<{
  totalRepairCost: number;
  finalOverdueFine: number;
  remainingDepositRefund: number;
  extraFineAmount: number;
}> {
  if (!db) throw new Error('Firestore not initialized');
  const resolvedMethod = params.paymentMethod ?? resolveBookingPaymentMethod(booking);
  if (params.entries.length === 0) {
    throw new Error('Select at least one damaged unit.');
  }

  const summary = getBookingPaymentSummary(booking);
  if (!summary.isBaseFullyPaid || summary.baseRemainingAmount > 0) {
    throw new Error(
      `Tidak dapat menyelesaikan pesanan: sisa tagihan Rp ${summary.baseRemainingAmount.toLocaleString('id-ID')} belum lunas.`
    );
  }

  const now = new Date();
  const includeOverdue = params.includeOverdueFine !== false;
  const overdueCalc = calculateOverdueFine(booking, bookingTenant, now);
  const newlyAssessedOverdue =
    includeOverdue && overdueCalc.isOverdue && booking.overdueFine === 0
      ? overdueCalc.estimatedFine
      : 0;
  const finalOverdueFine = Math.max(booking.overdueFine, newlyAssessedOverdue);

  const normalizedEntries = params.entries.map((e) => ({
    ...e,
    repairCost: Math.max(0, Number(e.repairCost) || 0),
    description: e.description.trim() || 'Post-rental equipment damage assessed.',
  }));

  const totalRepairCost = normalizedEntries.reduce((sum, e) => sum + e.repairCost, 0);
  const combinedFine = totalRepairCost + finalOverdueFine;
  const deductedFromDeposit = Math.min(combinedFine, booking.deposit);
  const extraFineAmount = Math.max(0, combinedFine - booking.deposit);
  const remainingDepositRefund = Math.max(0, booking.deposit - deductedFromDeposit);

  const damagedSet = new Set(normalizedEntries.map((e) => e.unitId));
  let depositPoolRemaining = Math.max(0, booking.deposit - finalOverdueFine);

  for (const entry of normalizedEntries) {
    const deductedForEntry = Math.min(entry.repairCost, depositPoolRemaining);
    depositPoolRemaining = Math.max(0, depositPoolRemaining - deductedForEntry);
    const extraForEntry = Math.max(0, entry.repairCost - deductedForEntry);

    await addDoc(collection(db, 'damage_reports'), {
      bookingId: booking.id,
      unitId: entry.unitId,
      tenantId: booking.tenantId,
      reportedBy: verifiedByUid,
      severity: entry.severity,
      description: entry.description,
      evidencePhotos: params.evidencePhotos,
      repairCost: entry.repairCost,
      deductedFromDeposit: deductedForEntry,
      extraFineAmount: extraForEntry,
      status: 'open',
      createdAt: Timestamp.fromDate(now),
    });
  }

  for (const item of booking.items) {
    const isDamaged = damagedSet.has(item.unitId);
    await updateDoc(doc(db, 'equipment_units', item.unitId), {
      status: isDamaged ? 'maintenance' : 'available',
      ...(isDamaged ? { condition: 'damaged' } : {}),
      lastCheckedAt: Timestamp.now(),
    });
  }

  const damagedLabels = normalizedEntries
    .map((e) => {
      const item = booking.items.find((i) => i.unitId === e.unitId);
      return item ? `${item.equipmentName} (${item.serialNumber})` : e.unitId;
    })
    .join(', ');

  const overdueNote =
    finalOverdueFine > 0
      ? ` + denda overdue Rp ${finalOverdueFine.toLocaleString('id-ID')}`
      : '';

  await updateDoc(doc(db, 'bookings', booking.id), {
    damageFine: totalRepairCost,
    overdueFine: finalOverdueFine,
    damagedUnitId: normalizedEntries[0].unitId,
    damagedUnitIds: normalizedEntries.map((e) => e.unitId),
    bookingStatus: 'completed',
    paymentStatus: remainingDepositRefund > 0 ? 'refunded' : 'paid',
    returnedAt: Timestamp.fromDate(now),
    returnNotes: `Dikembalikan dengan laporan kerusakan (${normalizedEntries.length} unit: ${damagedLabels}) — biaya perbaikan Rp ${totalRepairCost.toLocaleString('id-ID')}${overdueNote}.`,
    totalAmount:
      booking.subtotal +
      booking.deliveryFee +
      booking.deposit +
      extraFineAmount,
  });

  await syncAvailabilitySlotStatus(
    booking.id,
    'completed',
    booking.items.map((i) => i.unitId)
  );

  if (newlyAssessedOverdue > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'overdue_fine',
      category: 'revenue',
      amount: newlyAssessedOverdue,
      paymentMethod: resolvedMethod,
      notes: `Overdue fine on damaged return (${overdueCalc.billableLateHours}h late) for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  if (totalRepairCost > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'damage_fine',
      category: 'revenue',
      amount: totalRepairCost,
      paymentMethod: resolvedMethod,
      notes: `Damage fine (${normalizedEntries.length} unit) for ${booking.invoiceNumber} — Total Repair Rp ${totalRepairCost}, Extra Rp ${extraFineAmount}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  if (deductedFromDeposit > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: deductedFromDeposit,
      paymentMethod: resolvedMethod,
      notes: `Deposit forfeited to cover damage${finalOverdueFine > 0 ? ' & overdue' : ''} fine (${booking.invoiceNumber})`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  if (remainingDepositRefund > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: remainingDepositRefund,
      paymentMethod: resolvedMethod,
      notes: `Partial deposit refund after deduction (${booking.invoiceNumber})`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  return {
    totalRepairCost,
    finalOverdueFine,
    remainingDepositRefund,
    extraFineAmount,
  };
}


import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDocs,
  query,
  Timestamp,
  updateDoc,
  where,
  type DocumentData,
  type UpdateData,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { reacquireBookingLocks, syncAvailabilitySlotStatus } from '@/lib/availability';
import {
  computeNextPaymentStatus,
  getBookingPaymentSummary,
  reconcilePaymentsForRollback,
  resolveBookingPaymentMethod,
} from '@/lib/bookingPayments';
import { calculateOverdueFine } from '@/hooks/useOverdueCalc';
import type {
  Booking,
  BookingStatus,
  CourierStatus,
  DamageReport,
  PaymentStatus,
  Tenant,
  Transaction,
} from '@/types/schema';

async function getLoggedFineTotals(
  bookingId: string
): Promise<{ loggedOverdue: number; loggedDamage: number }> {
  if (!db) return { loggedOverdue: 0, loggedDamage: 0 };
  const snap = await getDocs(
    query(collection(db, 'transactions'), where('bookingId', '==', bookingId))
  );
  let loggedOverdue = 0;
  let loggedDamage = 0;
  for (const d of snap.docs) {
    const data = d.data() as Partial<Transaction>;
    const amt = Math.max(0, Number(data.amount) || 0);
    if (data.type === 'overdue_fine') loggedOverdue += amt;
    if (data.type === 'damage_fine') loggedDamage += amt;
  }
  return { loggedOverdue, loggedDamage };
}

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
  fineAmount: number
): Promise<void> {
  if (!db) throw new Error('Firestore not initialized');
  const nextTotalAmount =
    booking.subtotal + booking.deliveryFee + booking.deposit + fineAmount + booking.damageFine;

  const existingPayments = booking.payments ?? [];
  const nextPaymentStatus: PaymentStatus =
    existingPayments.length > 0
      ? computeNextPaymentStatus(nextTotalAmount, existingPayments)
      : fineAmount > 0 && booking.paymentStatus === 'paid'
        ? 'partial_paid'
        : booking.paymentStatus;

  await updateDoc(doc(db, 'bookings', booking.id), {
    bookingStatus: 'overdue',
    overdueFine: fineAmount,
    totalAmount: nextTotalAmount,
    paymentStatus: nextPaymentStatus,
  });
  await syncAvailabilitySlotStatus(booking.id, 'overdue');
}

export async function completeCleanReturnOp(
  booking: Booking,
  bookingTenant: Tenant,
  verifiedByUid: string,
  options?: {
    paymentMethod?: Transaction['paymentMethod'];
    waiveOverdueFine?: boolean;
  }
): Promise<{
  finalOverdueFine: number;
  netDepositRefund: number;
  extraOverdueDue: number;
  bookingStatus: BookingStatus;
}> {
  if (!db) throw new Error('Firestore not initialized');
  const resolvedMethod = options?.paymentMethod ?? resolveBookingPaymentMethod(booking);

  const summary = getBookingPaymentSummary(booking);
  if (!summary.isBaseFullyPaid || summary.baseRemainingAmount > 0) {
    throw new Error(
      `Tidak dapat menyelesaikan pesanan: sisa tagihan Rp ${summary.baseRemainingAmount.toLocaleString('id-ID')} belum lunas.`
    );
  }

  const now = new Date();
  const overdueCalc = calculateOverdueFine(booking, bookingTenant, now);
  const waivedOverdue = Boolean(
    options?.waiveOverdueFine && overdueCalc.isOverdue && booking.overdueFine === 0
  );
  const newlyAssessedOverdue =
    !waivedOverdue && overdueCalc.isOverdue && booking.overdueFine === 0
      ? overdueCalc.estimatedFine
      : 0;
  const finalOverdueFine = Math.max(booking.overdueFine, newlyAssessedOverdue);
  const totalDamageFine = Math.max(0, Number(booking.damageFine) || 0);

  const paidDeposit = Math.min(
    booking.deposit,
    Math.max(0, summary.verifiedAmount - (booking.subtotal + booking.deliveryFee))
  );
  const combinedFine = finalOverdueFine + totalDamageFine;
  const alreadyPaidForExistingFines = Math.min(
    combinedFine,
    Math.max(0, summary.verifiedAmount - summary.baseTotal)
  );
  const uncoveredFine = Math.max(0, combinedFine - alreadyPaidForExistingFines);
  const deductedForFine = Math.min(uncoveredFine, paidDeposit);
  const extraFineDue = Math.max(0, uncoveredFine - deductedForFine);
  const netDepositRefund = Math.max(0, paidDeposit - deductedForFine);
  const nextTotalAmount = summary.baseTotal + alreadyPaidForExistingFines + extraFineDue;

  if ((booking.overdueFine > 0 || totalDamageFine > 0) && extraFineDue > 0) {
    throw new Error(
      `Tidak dapat menyelesaikan pesanan: sisa tagihan denda Rp ${extraFineDue.toLocaleString('id-ID')} belum lunas.`
    );
  }

  const returnedTs = Timestamp.fromDate(now);
  const isFullySettledAfter = nextTotalAmount <= 0 || summary.verifiedAmount >= nextTotalAmount;
  const nextBookingStatus: BookingStatus = isFullySettledAfter
    ? 'completed'
    : 'pending_settlement';

  const nextPaymentStatus: PaymentStatus =
    nextTotalAmount > 0 && summary.verifiedAmount < nextTotalAmount
      ? summary.hasPendingInstallments
        ? 'waiting_verification'
        : 'partial_paid'
      : netDepositRefund > 0
        ? 'refunded'
        : 'paid';

  const returnNote = waivedOverdue
    ? `Pengembalian diverifikasi — keterlambatan (+${overdueCalc.billableLateHours} jam) dibebaskan dari denda oleh admin${totalDamageFine > 0 ? `; biaya kerusakan Rp ${totalDamageFine.toLocaleString('id-ID')}` : ''}.`
    : combinedFine > 0
      ? `Pengembalian diverifikasi — total denda Rp ${combinedFine.toLocaleString('id-ID')} (potong deposit Rp ${deductedForFine.toLocaleString('id-ID')}, refund sisa Rp ${netDepositRefund.toLocaleString('id-ID')}).`
      : 'Clean return verified — unit kembali tepat waktu dalam kondisi baik & deposit direfund penuh.';

  await updateDoc(doc(db, 'bookings', booking.id), {
    bookingStatus: nextBookingStatus,
    paymentStatus: nextPaymentStatus,
    overdueFine: finalOverdueFine,
    totalAmount: nextTotalAmount,
    returnedAt: returnedTs,
    returnNotes: returnNote,
    ...(booking.logisticsType === 'delivery'
      ? {
          courierStatus: 'returned' as const,
          'courierTimestamps.returned': booking.courierTimestamps?.returned ?? returnedTs,
        }
      : {}),
  });
  await syncAvailabilitySlotStatus(
    booking.id,
    nextBookingStatus,
    booking.items.map((i) => i.unitId)
  );

  const damagedSet = new Set<string>([
    ...(booking.damagedUnitIds ?? []),
    ...(booking.damagedUnitId ? [booking.damagedUnitId] : []),
  ]);
  for (const item of booking.items) {
    if (!damagedSet.has(item.unitId)) {
      await updateDoc(doc(db, 'equipment_units', item.unitId), {
        status: 'available',
        lastCheckedAt: Timestamp.now(),
      });
    }
  }

  if (combinedFine > 0) {
    const { loggedOverdue, loggedDamage } = await getLoggedFineTotals(booking.id);
    const paidOverdue = Math.min(finalOverdueFine, alreadyPaidForExistingFines);
    const paidDamage = Math.min(
      totalDamageFine,
      Math.max(0, alreadyPaidForExistingFines - paidOverdue)
    );
    const uncoveredOverdue = Math.max(0, finalOverdueFine - paidOverdue);
    const uncoveredDamage = Math.max(0, totalDamageFine - paidDamage);

    const depForOverdue = Math.min(uncoveredOverdue, deductedForFine);
    const depForDamage = Math.min(
      uncoveredDamage,
      Math.max(0, deductedForFine - depForOverdue)
    );

    const toLogOverdue = Math.min(
      Math.max(0, finalOverdueFine - loggedOverdue),
      paidOverdue + depForOverdue
    );
    const toLogDamage = Math.min(
      Math.max(0, totalDamageFine - loggedDamage),
      paidDamage + depForDamage
    );

    if (toLogOverdue > 0) {
      await addDoc(collection(db, 'transactions'), {
        tenantId: booking.tenantId,
        bookingId: booking.id,
        type: 'overdue_fine',
        category: 'revenue',
        amount: toLogOverdue,
        paymentMethod: resolvedMethod,
        notes: `Overdue fine collected on return (${overdueCalc.billableLateHours}h late) for ${booking.invoiceNumber}`,
        verifiedBy: verifiedByUid,
        createdAt: Timestamp.now(),
      });
    }

    if (toLogDamage > 0) {
      await addDoc(collection(db, 'transactions'), {
        tenantId: booking.tenantId,
        bookingId: booking.id,
        type: 'damage_fine',
        category: 'revenue',
        amount: toLogDamage,
        paymentMethod: resolvedMethod,
        notes: `Damage fine settled via deposit deduction for ${booking.invoiceNumber}`,
        verifiedBy: verifiedByUid,
        createdAt: Timestamp.now(),
      });
    }
  }

  if (deductedForFine > 0) {
    await addDoc(collection(db, 'transactions'), {
      tenantId: booking.tenantId,
      bookingId: booking.id,
      type: 'deposit_refund',
      category: 'liability',
      amount: deductedForFine,
      paymentMethod: resolvedMethod,
      notes: `Deposit applied to post-rental fine (${booking.invoiceNumber})`,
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
        deductedForFine > 0
          ? `Remaining deposit refund after fine deduction (${booking.invoiceNumber})`
          : `Clean return deposit refund for ${booking.invoiceNumber}`,
      verifiedBy: verifiedByUid,
      createdAt: Timestamp.now(),
    });
  }

  return {
    finalOverdueFine,
    netDepositRefund,
    extraOverdueDue: extraFineDue,
    bookingStatus: nextBookingStatus,
  };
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
  },
  verifiedByUid: string
): Promise<{
  totalRepairCost: number;
  finalOverdueFine: number;
  remainingDepositRefund: number;
  extraFineAmount: number;
  bookingStatus: BookingStatus;
}> {
  if (!db) throw new Error('Firestore not initialized');
  if (params.entries.length === 0) {
    throw new Error('Select at least one damaged unit.');
  }

  const summary = getBookingPaymentSummary(booking);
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
    description: e.description.trim() || 'Equipment damage assessed.',
  }));

  const totalRepairCost = normalizedEntries.reduce((sum, e) => sum + e.repairCost, 0);
  const existingFines = (booking.overdueFine || 0) + (booking.damageFine || 0);
  const alreadyPaidForExistingFines = Math.min(
    existingFines,
    Math.max(0, summary.verifiedAmount - summary.baseTotal)
  );
  const nextDamageFine = (booking.damageFine || 0) + totalRepairCost;
  const uncoveredOverdue = Math.max(0, finalOverdueFine - alreadyPaidForExistingFines);
  const combinedFine = nextDamageFine + finalOverdueFine;
  const uncoveredCombinedFine = Math.max(0, combinedFine - alreadyPaidForExistingFines);
  const deductedFromDeposit = Math.min(uncoveredCombinedFine, booking.deposit);
  const extraFineAmount = Math.max(0, uncoveredCombinedFine - deductedFromDeposit);
  const remainingDepositRefund = Math.max(0, booking.deposit - deductedFromDeposit);
  const nextTotalAmount = summary.baseTotal + alreadyPaidForExistingFines + extraFineAmount;

  const damagedSet = new Set(normalizedEntries.map((e) => e.unitId));
  let depositPoolRemaining = Math.max(
    0,
    booking.deposit - uncoveredOverdue - (booking.damageFine || 0)
  );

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
    if (damagedSet.has(item.unitId)) {
      await updateDoc(doc(db, 'equipment_units', item.unitId), {
        status: 'maintenance',
        condition: 'damaged',
        lastCheckedAt: Timestamp.now(),
      });
    }
  }

  const mergedDamagedUnitIds = Array.from(
    new Set([
      ...(booking.damagedUnitIds ?? []),
      ...(booking.damagedUnitId ? [booking.damagedUnitId] : []),
      ...normalizedEntries.map((e) => e.unitId),
    ])
  );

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

  const nextPaymentStatus: PaymentStatus =
    (booking.payments ?? []).length > 0
      ? computeNextPaymentStatus(nextTotalAmount, booking.payments ?? [])
      : nextTotalAmount > 0 && summary.verifiedAmount < nextTotalAmount
        ? 'partial_paid'
        : booking.paymentStatus;

  const shouldFlagOverdue =
    newlyAssessedOverdue > 0 && booking.bookingStatus === 'active_rent';
  const nextBookingStatus: BookingStatus = shouldFlagOverdue
    ? 'overdue'
    : booking.bookingStatus;

  await updateDoc(doc(db, 'bookings', booking.id), {
    damageFine: nextDamageFine,
    overdueFine: finalOverdueFine,
    damagedUnitId: mergedDamagedUnitIds[0],
    damagedUnitIds: mergedDamagedUnitIds,
    totalAmount: nextTotalAmount,
    paymentStatus: nextPaymentStatus,
    ...(shouldFlagOverdue ? { bookingStatus: 'overdue' as const } : {}),
    returnNotes: `Laporan kerusakan dicatat (${normalizedEntries.length} unit: ${damagedLabels}) — biaya perbaikan Rp ${nextDamageFine.toLocaleString('id-ID')}${overdueNote}.`,
  });

  if (shouldFlagOverdue) {
    await syncAvailabilitySlotStatus(booking.id, 'overdue');
  }

  return {
    totalRepairCost: nextDamageFine,
    finalOverdueFine,
    remainingDepositRefund,
    extraFineAmount,
    bookingStatus: nextBookingStatus,
  };
}

export function getAllowedRollbackTargets(booking: Booking): BookingStatus[] {
  const verifiedAmount = getBookingPaymentSummary(booking).verifiedAmount;
  switch (booking.bookingStatus) {
    case 'completed':
    case 'pending_settlement':
      return ['active_rent', 'confirmed'];
    case 'cancelled':
      return verifiedAmount > 0 ? ['confirmed', 'pending_payment'] : ['pending_payment'];
    case 'overdue':
      return ['active_rent', 'confirmed'];
    case 'active_rent':
      return ['confirmed'];
    case 'confirmed':
      return ['pending_payment'];
    case 'pending_payment':
    case 'waiting_verification':
    default:
      return [];
  }
}

export async function rollbackBookingStatusOp(
  booking: Booking,
  params: {
    targetStatus: BookingStatus;
    cleanupSettlementTransactions: boolean;
    targetCourierStatus?: CourierStatus;
    reason?: string;
  },
  _superadminUid: string
): Promise<{ removedTransactions: number; removedDamageReports: number }> {
  if (!db) throw new Error('Firestore not initialized');
  const allowed = getAllowedRollbackTargets(booking);
  if (!allowed.includes(params.targetStatus)) {
    throw new Error(
      `Rollback dari "${booking.bookingStatus}" ke "${params.targetStatus}" tidak diperbolehkan.`
    );
  }

  const fromStatus = booking.bookingStatus;
  const wasReturned = fromStatus === 'completed' || fromStatus === 'pending_settlement';
  if (wasReturned || fromStatus === 'cancelled') {
    await reacquireBookingLocks(booking, params.targetStatus);
  } else {
    await syncAvailabilitySlotStatus(booking.id, params.targetStatus);
  }

  let removedTransactions = 0;
  let removedDamageReports = 0;

  if (params.cleanupSettlementTransactions) {
    const txSnap = await getDocs(
      query(collection(db, 'transactions'), where('bookingId', '==', booking.id))
    );
    for (const txDoc of txSnap.docs) {
      const txData = txDoc.data() as Partial<Transaction>;
      const type = txData.type;
      const notes = txData.notes ?? '';
      let shouldDelete = false;

      if (wasReturned) {
        shouldDelete =
          type === 'deposit_refund' || type === 'damage_fine' || type === 'overdue_fine';
      } else if (fromStatus === 'cancelled') {
        shouldDelete =
          type === 'deposit_refund' ||
          type === 'operational_expense' ||
          (type === 'rental_income' && notes.includes('Forfeited deposit on cancelled booking'));
      } else if (
        fromStatus === 'overdue' ||
        booking.damageFine > 0 ||
        booking.overdueFine > 0
      ) {
        shouldDelete =
          type === 'overdue_fine' || (booking.damageFine > 0 && type === 'damage_fine');
      }

      if (shouldDelete) {
        await deleteDoc(txDoc.ref);
        removedTransactions += 1;
      }
    }

    if (wasReturned || booking.damageFine > 0) {
      const dmgSnap = await getDocs(
        query(collection(db, 'damage_reports'), where('bookingId', '==', booking.id))
      );
      for (const dmgDoc of dmgSnap.docs) {
        await deleteDoc(dmgDoc.ref);
        removedDamageReports += 1;
      }
    }
  }

  const baseTotal =
    Math.max(0, Number(booking.subtotal) || 0) +
    Math.max(0, Number(booking.deliveryFee) || 0) +
    Math.max(0, Number(booking.deposit) || 0);
  const effectiveTotalAfterRollback = params.cleanupSettlementTransactions
    ? baseTotal
    : Math.max(baseTotal, Number(booking.totalAmount) || 0);

  const rawPayments = booking.payments ?? [];
  const cleanedPayments = params.cleanupSettlementTransactions
    ? reconcilePaymentsForRollback(rawPayments, baseTotal)
    : rawPayments;

  const cleanedAmountPaid =
    rawPayments.length > 0
      ? cleanedPayments
          .filter((p) => p.status === 'verified')
          .reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
      : booking.paymentStatus === 'unpaid'
        ? 0
        : effectiveTotalAfterRollback > 0
          ? Math.min(effectiveTotalAfterRollback, Math.max(0, Number(booking.amountPaid) || 0))
          : 0;

  const nextPaymentStatus: PaymentStatus =
    rawPayments.length > 0
      ? computeNextPaymentStatus(effectiveTotalAfterRollback, cleanedPayments)
      : effectiveTotalAfterRollback > 0 && cleanedAmountPaid >= effectiveTotalAfterRollback
        ? 'paid'
        : cleanedAmountPaid > 0
          ? 'partial_paid'
          : 'unpaid';

  const trimmedReason = params.reason?.trim() ?? '';
  const patch: UpdateData<DocumentData> = {
    bookingStatus: params.targetStatus,
    paymentStatus: nextPaymentStatus,
    returnNotes: trimmedReason
      ? `Rollback status (${fromStatus} -> ${params.targetStatus}): ${trimmedReason}`
      : deleteField(),
  };

  if (params.cleanupSettlementTransactions) {
    patch.overdueFine = 0;
    patch.damageFine = 0;
    patch.totalAmount = baseTotal;
    patch.amountPaid = cleanedAmountPaid;
    if (rawPayments.length > 0) {
      patch.payments = cleanedPayments;
    }
    patch.damagedUnitId = deleteField();
    patch.damagedUnitIds = deleteField();
  }

  if (wasReturned) {
    patch.returnedAt = deleteField();
    if (booking.logisticsType === 'delivery') {
      const nextCourier: CourierStatus =
        params.targetStatus === 'confirmed'
          ? 'pending_dispatch'
          : (params.targetCourierStatus ?? 'pickup_scheduled');
      patch.courierStatus = nextCourier;
      patch['courierTimestamps.returned'] = deleteField();
    }
  }

  if (fromStatus === 'cancelled') {
    patch.cancelledAt = deleteField();
  }

  if (params.targetStatus === 'confirmed' || params.targetStatus === 'pending_payment') {
    patch.dispatchedAt = deleteField();
    if (booking.logisticsType === 'delivery') {
      patch.courierStatus = 'pending_dispatch';
    }
  }

  if (params.targetStatus === 'pending_payment') {
    patch.paidAt = deleteField();
  }

  await updateDoc(doc(db, 'bookings', booking.id), patch);

  const unitTargetStatus =
    params.targetStatus === 'active_rent' || params.targetStatus === 'overdue'
      ? 'rented'
      : 'available';

  for (const item of booking.items) {
    await updateDoc(doc(db, 'equipment_units', item.unitId), {
      status: unitTargetStatus,
      condition: 'good',
      lastCheckedAt: Timestamp.now(),
    });
  }

  return { removedTransactions, removedDamageReports };
}


import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  addDoc,
  collection,
  doc,
  getDocs,
  query,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import {
  AlertTriangle,
  Banknote,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Eye,
  FileDown,
  RotateCcw,
  Search,
  ShieldAlert,
  Store,
  Truck,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { db, storage } from '@/lib/firebase';
import { syncAvailabilitySlotStatus } from '@/lib/availability';
import { expireStalePendingBookings, getPaymentExpiryInfo } from '@/lib/bookingExpiry';
import { generateInvoicePdf } from '@/lib/invoicePdf';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/hooks/useI18n';
import { calculateOverdueFine } from '@/hooks/useOverdueCalc';
import { usePlatformSettings } from '@/hooks/usePlatformSettings';
import { useTenant } from '@/hooks/useTenant';
import {
  applyOverdueFineOp,
  cancelBookingOp,
  completeCleanReturnOp,
  getAllowedRollbackTargets,
  rollbackBookingStatusOp,
  savePreRentalChecklistOp,
  submitDamageReportOp,
  type DamageReportUnitEntry,
} from '@/features/bookings/bookingInspectionOps';
import { BookingDetailModal } from '@/features/bookings/BookingDetailModal';
import {
  computeNextPaymentStatus,
  getBookingPaymentSummary,
  resolveBookingPaymentMethod,
  suggestPaymentStageName,
} from '@/lib/bookingPayments';
import { CurrencyText } from '@/components/shared/CurrencyText';
import { ImagePreviewModal } from '@/components/shared/ImagePreviewModal';
import { MembershipBadge } from '@/components/shared/MembershipBadge';
import { SerialNumberTag } from '@/components/shared/SerialNumberTag';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { EmptyState } from '@/components/shared/EmptyState';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type {
  Booking,
  BookingPayment,
  BookingStatus,
  CourierStatus,
  DamageReport,
  Transaction,
  UserProfile,
} from '@/types/schema';

const PAGE_SIZE = 10;

type BookingsTabFilter = 'all' | BookingStatus | 'damage_reports';

function formatCompactDate(ts: Timestamp): string {
  return ts.toDate().toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatPaymentLabel(
  status: Booking['paymentStatus'],
  tx: (en: string, id: string) => string
): string {
  switch (status) {
    case 'paid':
      return tx('Paid', 'Lunas');
    case 'partial_paid':
      return tx('Partially Paid', 'Dibayar Sebagian');
    case 'waiting_verification':
      return tx('Verifying Receipt', 'Cek Bukti');
    case 'refunded':
      return tx('Refunded', 'Refund');
    default:
      return tx('Unpaid', 'Belum Bayar');
  }
}

export function AdminBookingsPage() {
  const queryClient = useQueryClient();
  const { userProfile } = useAuth();
  const { tx } = useI18n();
  const { settings } = usePlatformSettings();
  const { activeTenantId, activeTenant, isAllTenants, tenantById } = useTenant();

  const [statusFilter, setStatusFilter] = useState<BookingsTabFilter>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyPaymentId, setBusyPaymentId] = useState<string | null>(null);
  const [detailBookingId, setDetailBookingId] = useState<string | null>(null);
  const [receiptPreview, setReceiptPreview] = useState<{ url: string; label: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const expiredSweepIdsRef = useRef<Set<string>>(new Set());
  const confirmedSweepIdsRef = useRef<Set<string>>(new Set());
  const [searchParams, setSearchParams] = useSearchParams();
  const autoOpenedBookingIdRef = useRef<string | null>(null);

  // Pre-rental handover dialog (triggered from Booking Detail Modal)
  const [handoverTarget, setHandoverTarget] = useState<Booking | null>(null);
  const [handoverNotes, setHandoverNotes] = useState(
    'Sensor clean, shutter count verified, all batteries charged 100%, lens elements scratch-free.'
  );
  const [handoverPhotosText, setHandoverPhotosText] = useState('');
  const [savingHandover, setSavingHandover] = useState(false);

  // Post-rental multi-unit damage assessment dialog (triggered from Booking Detail Modal)
  const [damageTarget, setDamageTarget] = useState<Booking | null>(null);
  const [damageEntries, setDamageEntries] = useState<
    Record<
      string,
      { selected: boolean; severity: DamageReport['severity']; repairCost: number; description: string }
    >
  >({});
  const [damageIncludeOverdue, setDamageIncludeOverdue] = useState(true);
  const [damagePaymentMethod, setDamagePaymentMethod] =
    useState<Transaction['paymentMethod']>('bank_transfer');
  const [damagePhotosText, setDamagePhotosText] = useState('');
  const [savingDamage, setSavingDamage] = useState(false);

  // Overdue fine modal (configurable amount & payment method)
  const [overdueTarget, setOverdueTarget] = useState<{
    booking: Booking;
    fineAmount: number;
  } | null>(null);
  const [overdueAmountInput, setOverdueAmountInput] = useState('');
  const [overdueMethod, setOverdueMethod] =
    useState<Transaction['paymentMethod']>('bank_transfer');
  const [savingOverdue, setSavingOverdue] = useState(false);

  // Cancel booking with DP/payment refund policy dialog
  const [cancelTarget, setCancelTarget] = useState<Booking | null>(null);
  const [cancelPolicy, setCancelPolicy] = useState<'full_refund' | 'forfeit' | 'custom'>('full_refund');
  const [cancelCustomRefund, setCancelCustomRefund] = useState(0);
  const [cancelPaymentMethod, setCancelPaymentMethod] =
    useState<Transaction['paymentMethod']>('bank_transfer');
  const [cancelReason, setCancelReason] = useState('');
  const [savingCancel, setSavingCancel] = useState(false);

  // Reject payment installment modal (optional reason)
  const [rejectTarget, setRejectTarget] = useState<{
    booking: Booking;
    payment: BookingPayment;
  } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [savingReject, setSavingReject] = useState(false);

  // Direct Admin Payment recording modal
  const [directPayTarget, setDirectPayTarget] = useState<Booking | null>(null);
  const [directPayStage, setDirectPayStage] = useState('');
  const [directPayAmount, setDirectPayAmount] = useState('');
  const [directPayMethod, setDirectPayMethod] = useState<Transaction['paymentMethod']>('cash');
  const [directPayNotes, setDirectPayNotes] = useState('');
  const [directPayFile, setDirectPayFile] = useState<File | null>(null);
  const [directPayProofUrl, setDirectPayProofUrl] = useState('');
  const [savingDirectPay, setSavingDirectPay] = useState(false);

  // Incomplete courier return confirmation (G2)
  const [cleanReturnConfirmTarget, setCleanReturnConfirmTarget] = useState<Booking | null>(null);

  // Superadmin status rollback modal (G1)
  const [rollbackTarget, setRollbackTarget] = useState<Booking | null>(null);
  const [rollbackToStatus, setRollbackToStatus] = useState<BookingStatus>('confirmed');
  const [rollbackCourierStatus, setRollbackCourierStatus] =
    useState<CourierStatus>('pickup_scheduled');
  const [rollbackCleanupTx, setRollbackCleanupTx] = useState(true);
  const [rollbackReason, setRollbackReason] = useState('');
  const [savingRollback, setSavingRollback] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const { data: rentersById = {} } = useQuery<Record<string, UserProfile>>({
    queryKey: ['admin-bookings', 'renters'],
    enabled: Boolean(db),
    queryFn: async () => {
      if (!db) return {};
      const snap = await getDocs(collection(db, 'users'));
      const map: Record<string, UserProfile> = {};
      snap.docs.forEach((d) => {
        map[d.id] = { uid: d.id, ...d.data() } as UserProfile;
      });
      return map;
    },
  });

  const { data: bookings = [], isLoading } = useQuery<Booking[]>({
    queryKey: ['bookings', 'tenant', isAllTenants ? 'all' : activeTenantId],
    enabled: Boolean(db && (isAllTenants || activeTenantId)),
    queryFn: async () => {
      if (!db || (!isAllTenants && !activeTenantId)) return [];
      const q = isAllTenants
        ? collection(db, 'bookings')
        : query(collection(db, 'bookings'), where('tenantId', '==', activeTenantId));
      const snap = await getDocs(q);
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as Booking)
        .sort(
          (a, b) =>
            b.startDate.toMillis() - a.startDate.toMillis() ||
            b.createdAt.toMillis() - a.createdAt.toMillis()
        );
    },
  });

  const { data: damageReports = [] } = useQuery<DamageReport[]>({
    queryKey: ['damage_reports', isAllTenants ? 'all' : activeTenantId],
    enabled: Boolean(db && (isAllTenants || activeTenantId)),
    queryFn: async () => {
      if (!db || (!isAllTenants && !activeTenantId)) return [];
      const q = isAllTenants
        ? collection(db, 'damage_reports')
        : query(collection(db, 'damage_reports'), where('tenantId', '==', activeTenantId));
      const snap = await getDocs(q);
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as DamageReport)
        .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
    },
  });

  const bookingsById = useMemo(() => {
    const map: Record<string, Booking> = {};
    bookings.forEach((b) => {
      map[b.id] = b;
    });
    return map;
  }, [bookings]);

  useEffect(() => {
    const candidates = bookings.filter(
      (b) =>
        !expiredSweepIdsRef.current.has(b.id) &&
        getPaymentExpiryInfo(b, settings.paymentExpiryHours, nowMs).isExpired
    );
    if (candidates.length === 0) return;

    candidates.forEach((b) => expiredSweepIdsRef.current.add(b.id));
    void expireStalePendingBookings(candidates, settings.paymentExpiryHours, nowMs).then(
      async (expiredInvoices) => {
        if (expiredInvoices.length > 0) {
          await queryClient.invalidateQueries({ queryKey: ['bookings'] });
          await queryClient.invalidateQueries({ queryKey: ['availability'] });
          await queryClient.invalidateQueries({ queryKey: ['sidebar-badges'] });
          toast.info(
            tx(
              `${expiredInvoices.length} expired unpaid booking(s) auto-cancelled & units released (${expiredInvoices.join(', ')}).`,
              `${expiredInvoices.length} booking belum dibayar kedaluwarsa & unit dilepas otomatis (${expiredInvoices.join(', ')}).`
            )
          );
        }
      }
    );
  }, [bookings, nowMs, queryClient, settings.paymentExpiryHours, tx]);

  useEffect(() => {
    if (!db) return;
    const firestore = db;
    const toAutoConfirm = bookings.filter((b) => {
      if (confirmedSweepIdsRef.current.has(b.id)) return false;
      if (b.bookingStatus !== 'pending_payment' && b.bookingStatus !== 'waiting_verification') {
        return false;
      }
      return getBookingPaymentSummary(b).verifiedAmount > 0;
    });
    if (toAutoConfirm.length === 0) return;

    toAutoConfirm.forEach((b) => confirmedSweepIdsRef.current.add(b.id));
    void Promise.all(
      toAutoConfirm.map(async (b) => {
        const verifiedTranche = (b.payments ?? []).find((p) => p.status === 'verified');
        await updateDoc(doc(firestore, 'bookings', b.id), {
          bookingStatus: 'confirmed',
          paidAt: b.paidAt ?? verifiedTranche?.verifiedAt ?? Timestamp.now(),
        });
        await syncAvailabilitySlotStatus(b.id, 'confirmed');
      })
    ).then(async () => {
      await queryClient.invalidateQueries({ queryKey: ['bookings'] });
      await queryClient.invalidateQueries({ queryKey: ['availability'] });
      await queryClient.invalidateQueries({ queryKey: ['logistics'] });
      await queryClient.invalidateQueries({ queryKey: ['sidebar-badges'] });
    });
  }, [bookings, queryClient]);

  useEffect(() => {
    const openId = searchParams.get('open');
    if (!openId || bookings.length === 0 || autoOpenedBookingIdRef.current === openId) return;
    const target = bookings.find((b) => b.id === openId);
    if (!target) return;

    autoOpenedBookingIdRef.current = openId;
    setDetailBookingId(target.id);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('open');
    setSearchParams(nextParams, { replace: true });
  }, [bookings, searchParams, setSearchParams]);

  const isWaitingPaymentVerification = (b: Booking) =>
    b.bookingStatus === 'waiting_verification' ||
    (b.bookingStatus === 'pending_payment' && b.paymentStatus === 'waiting_verification');

  const counts = useMemo(() => {
    const map: Record<BookingStatus, number> = {
      pending_payment: 0,
      waiting_verification: 0,
      confirmed: 0,
      active_rent: 0,
      overdue: 0,
      completed: 0,
      cancelled: 0,
    };
    bookings.forEach((b) => {
      if (isWaitingPaymentVerification(b)) {
        map.waiting_verification += 1;
      } else {
        map[b.bookingStatus] = (map[b.bookingStatus] ?? 0) + 1;
      }
    });
    return map;
  }, [bookings]);

  const filtered = useMemo(() => {
    if (statusFilter === 'damage_reports') return [];
    const q = search.trim().toLowerCase();
    return bookings.filter((b) => {
      if (statusFilter === 'waiting_verification') {
        if (!isWaitingPaymentVerification(b)) return false;
      } else if (statusFilter === 'pending_payment') {
        if (b.bookingStatus !== 'pending_payment' || b.paymentStatus === 'waiting_verification') {
          return false;
        }
      } else if (statusFilter !== 'all' && b.bookingStatus !== statusFilter) {
        return false;
      }
      if (!q) return true;
      const renterName = rentersById[b.userId]?.displayName?.toLowerCase() ?? '';
      const branchName = tenantById[b.tenantId]?.name?.toLowerCase() ?? '';
      return (
        b.invoiceNumber.toLowerCase().includes(q) ||
        renterName.includes(q) ||
        branchName.includes(q) ||
        b.items.some(
          (i) =>
            i.equipmentName.toLowerCase().includes(q) || i.serialNumber.toLowerCase().includes(q)
        )
      );
    });
  }, [bookings, statusFilter, search, rentersById, tenantById]);

  const filteredDamageReports = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return damageReports;
    return damageReports.filter((rep) => {
      const b = bookingsById[rep.bookingId];
      const renterName = b ? rentersById[b.userId]?.displayName?.toLowerCase() ?? '' : '';
      return (
        rep.description.toLowerCase().includes(q) ||
        rep.severity.toLowerCase().includes(q) ||
        (b?.invoiceNumber ?? rep.bookingId).toLowerCase().includes(q) ||
        renterName.includes(q)
      );
    });
  }, [damageReports, search, bookingsById, rentersById]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginated = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  if (!isAllTenants && (!activeTenantId || !activeTenant)) {
    return (
      <EmptyState
        icon={CalendarClock}
        title={tx('No active rental branch selected', 'Belum ada cabang rental dipilih')}
        description={tx(
          'Select a tenant branch to manage incoming reservations & inspections.',
          'Pilih cabang untuk mengelola pemesanan & inspeksi.'
        )}
      />
    );
  }

  const invalidateAllBookingQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['bookings'] }),
      queryClient.invalidateQueries({ queryKey: ['logistics'] }),
      queryClient.invalidateQueries({ queryKey: ['transactions'] }),
      queryClient.invalidateQueries({ queryKey: ['equipment_units'] }),
      queryClient.invalidateQueries({ queryKey: ['availability'] }),
      queryClient.invalidateQueries({ queryKey: ['damage_reports'] }),
      queryClient.invalidateQueries({ queryKey: ['sidebar-badges'] }),
    ]);
  };

  const logVerifiedPaymentDelta = async (
    booking: Booking,
    prevVerifiedAmount: number,
    newVerifiedAmount: number,
    stageLabel: string,
    proofUrl?: string,
    paymentMethod: Transaction['paymentMethod'] = 'bank_transfer'
  ) => {
    if (!db || !userProfile) return;
    const rentalPortion = booking.subtotal + booking.deliveryFee;
    const prevRentalCovered = Math.min(prevVerifiedAmount, rentalPortion);
    const newRentalCovered = Math.min(newVerifiedAmount, rentalPortion);
    const deltaRental = Math.max(0, newRentalCovered - prevRentalCovered);

    const prevDepositCovered = Math.max(0, prevVerifiedAmount - rentalPortion);
    const newDepositCovered = Math.min(
      booking.deposit,
      Math.max(0, newVerifiedAmount - rentalPortion)
    );
    const deltaDeposit = Math.max(0, newDepositCovered - prevDepositCovered);

    if (deltaRental > 0) {
      await addDoc(collection(db, 'transactions'), {
        tenantId: booking.tenantId,
        bookingId: booking.id,
        type: 'rental_income',
        category: 'revenue',
        amount: deltaRental,
        paymentMethod,
        ...(proofUrl ? { proofUrl } : {}),
        notes: `${stageLabel} — ${booking.invoiceNumber}`,
        verifiedBy: userProfile.uid,
        createdAt: Timestamp.now(),
      });
    }

    if (deltaDeposit > 0) {
      await addDoc(collection(db, 'transactions'), {
        tenantId: booking.tenantId,
        bookingId: booking.id,
        type: 'deposit_in',
        category: 'liability',
        amount: deltaDeposit,
        paymentMethod,
        ...(proofUrl ? { proofUrl } : {}),
        notes: `${stageLabel} (Deposit) — ${booking.invoiceNumber}`,
        verifiedBy: userProfile.uid,
        createdAt: Timestamp.now(),
      });
    }
  };

  const handleVerifyInstallment = async (booking: Booking, payment: BookingPayment) => {
    if (!db || !userProfile) return;
    setBusyPaymentId(payment.id);
    try {
      const prevSummary = getBookingPaymentSummary(booking);
      const nextPayments: BookingPayment[] = (booking.payments ?? []).map((p) =>
        p.id === payment.id
          ? {
              ...p,
              status: 'verified',
              verifiedAt: Timestamp.now(),
              verifiedBy: userProfile.uid,
            }
          : p
      );
      const newVerifiedAmount = nextPayments
        .filter((p) => p.status === 'verified')
        .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
      const nextPaymentStatus = computeNextPaymentStatus(booking.totalAmount, nextPayments);
      const isNowPaid = nextPaymentStatus === 'paid';
      const hasVerifiedPayment = newVerifiedAmount > 0;
      const shouldConfirm =
        hasVerifiedPayment &&
        (booking.bookingStatus === 'pending_payment' ||
          booking.bookingStatus === 'waiting_verification');

      await updateDoc(doc(db, 'bookings', booking.id), {
        payments: nextPayments,
        amountPaid: newVerifiedAmount,
        paymentStatus: nextPaymentStatus,
        ...(shouldConfirm
          ? { bookingStatus: 'confirmed', paidAt: booking.paidAt ?? Timestamp.now() }
          : {}),
      });

      if (shouldConfirm) {
        await syncAvailabilitySlotStatus(booking.id, 'confirmed');
      }

      await logVerifiedPaymentDelta(
        booking,
        prevSummary.verifiedAmount,
        newVerifiedAmount,
        payment.stageName,
        payment.proofUrl
      );

      await invalidateAllBookingQueries();
      toast.success(
        isNowPaid
          ? tx(
              `${payment.stageName} verified — ${booking.invoiceNumber} is now Paid & Confirmed.`,
              `${payment.stageName} terverifikasi — ${booking.invoiceNumber} Lunas & Dikonfirmasi.`
            )
          : tx(
              `${payment.stageName} (Rp ${payment.amount.toLocaleString('id-ID')}) verified & booking confirmed. Remaining Rp ${Math.max(0, booking.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} due before completion.`,
              `${payment.stageName} (Rp ${payment.amount.toLocaleString('id-ID')}) terverifikasi & booking dikonfirmasi. Sisa Rp ${Math.max(0, booking.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} wajib dilunasi sebelum selesai.`
            )
      );
    } catch (error) {
      console.error('Verify installment error:', error);
      toast.error(tx('Failed to verify installment.', 'Gagal memverifikasi termin pembayaran.'));
    } finally {
      setBusyPaymentId(null);
    }
  };

  const openDirectPaymentDialog = (booking: Booking) => {
    const summary = getBookingPaymentSummary(booking);
    const defaultAmount =
      summary.remainingAmount > 0 ? summary.remainingAmount : booking.totalAmount;
    setDirectPayTarget(booking);
    setDirectPayAmount(String(defaultAmount));
    setDirectPayStage(
      suggestPaymentStageName(booking, defaultAmount, summary.remainingAmount, tx)
    );
    setDirectPayMethod('cash');
    setDirectPayNotes('');
    setDirectPayFile(null);
    setDirectPayProofUrl('');
  };

  const handleConfirmDirectPayment = async () => {
    if (!db || !userProfile || !directPayTarget) return;
    const prevSummary = getBookingPaymentSummary(directPayTarget);
    const amount = Math.round(Number(directPayAmount) || 0);
    if (amount <= 0) {
      toast.error(tx('Enter a valid payment amount.', 'Masukkan nominal pembayaran yang valid.'));
      return;
    }
    if (prevSummary.remainingAmount > 0 && amount > prevSummary.remainingAmount) {
      toast.error(
        tx(
          `Amount exceeds remaining balance (Rp ${prevSummary.remainingAmount.toLocaleString('id-ID')}).`,
          `Nominal melebihi sisa tagihan (Rp ${prevSummary.remainingAmount.toLocaleString('id-ID')}).`
        )
      );
      return;
    }

    setSavingDirectPay(true);
    setBusyId(directPayTarget.id);
    try {
      let finalProofUrl = directPayProofUrl.trim();
      if (directPayFile && storage) {
        const safeName = directPayFile.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storageRef = ref(
          storage,
          `payment_proofs/${directPayTarget.id}/${Date.now()}_${safeName}`
        );
        await uploadBytes(storageRef, directPayFile);
        finalProofUrl = await getDownloadURL(storageRef);
      }

      const nowTs = Timestamp.now();
      const trimmedNotes = directPayNotes.trim();
      const stageName =
        directPayStage.trim() ||
        suggestPaymentStageName(directPayTarget, amount, prevSummary.remainingAmount, tx);

      const newPayment: BookingPayment = {
        id: `adm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        stageName,
        amount,
        proofUrl: finalProofUrl,
        status: 'verified',
        paymentMethod: directPayMethod,
        recordedByAdmin: true,
        uploadedAt: nowTs,
        verifiedAt: nowTs,
        verifiedBy: userProfile.uid,
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
      };

      const nextPayments = [...(directPayTarget.payments ?? []), newPayment];
      const newVerifiedAmount = nextPayments
        .filter((p) => p.status === 'verified')
        .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
      const nextPaymentStatus = computeNextPaymentStatus(
        directPayTarget.totalAmount,
        nextPayments
      );
      const isNowPaid = nextPaymentStatus === 'paid';
      const hasVerifiedPayment = newVerifiedAmount > 0;
      const shouldConfirm =
        hasVerifiedPayment &&
        (directPayTarget.bookingStatus === 'pending_payment' ||
          directPayTarget.bookingStatus === 'waiting_verification');

      await updateDoc(doc(db, 'bookings', directPayTarget.id), {
        payments: nextPayments,
        amountPaid: newVerifiedAmount,
        paymentStatus: nextPaymentStatus,
        ...(finalProofUrl && !directPayTarget.paymentProofUrl
          ? { paymentProofUrl: finalProofUrl }
          : {}),
        ...(shouldConfirm
          ? { bookingStatus: 'confirmed', paidAt: directPayTarget.paidAt ?? nowTs }
          : {}),
      });

      if (shouldConfirm) {
        await syncAvailabilitySlotStatus(directPayTarget.id, 'confirmed');
      }

      await logVerifiedPaymentDelta(
        directPayTarget,
        prevSummary.verifiedAmount,
        newVerifiedAmount,
        stageName,
        finalProofUrl || undefined,
        directPayMethod
      );

      await invalidateAllBookingQueries();
      toast.success(
        isNowPaid
          ? tx(
              `${stageName} recorded — ${directPayTarget.invoiceNumber} is now Paid & Confirmed.`,
              `${stageName} dicatat — ${directPayTarget.invoiceNumber} kini Lunas & Dikonfirmasi.`
            )
          : tx(
              `${stageName} (Rp ${amount.toLocaleString('id-ID')}) recorded${shouldConfirm ? ' & booking confirmed' : ''}. Remaining Rp ${Math.max(0, directPayTarget.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} due before completion.`,
              `${stageName} (Rp ${amount.toLocaleString('id-ID')}) dicatat${shouldConfirm ? ' & booking dikonfirmasi' : ''}. Sisa Rp ${Math.max(0, directPayTarget.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} wajib dilunasi sebelum selesai.`
            )
      );
      setDirectPayTarget(null);
    } catch (error) {
      console.error('Direct payment error:', error);
      toast.error(
        tx('Failed to record direct payment.', 'Gagal mencatat pembayaran langsung.')
      );
    } finally {
      setSavingDirectPay(false);
      setBusyId(null);
    }
  };

  const openRejectInstallmentDialog = (booking: Booking, payment: BookingPayment) => {
    setRejectTarget({ booking, payment });
    setRejectReason('');
  };

  const handleConfirmRejectInstallment = async () => {
    if (!db || !userProfile || !rejectTarget) return;
    const { booking, payment } = rejectTarget;
    const trimmedReason = rejectReason.trim();
    setSavingReject(true);
    setBusyPaymentId(payment.id);
    try {
      const nextPayments: BookingPayment[] = (booking.payments ?? []).map((p) =>
        p.id === payment.id
          ? {
              ...p,
              status: 'rejected',
              ...(trimmedReason ? { notes: trimmedReason } : {}),
            }
          : p
      );
      const nextPaymentStatus = computeNextPaymentStatus(booking.totalAmount, nextPayments);
      await updateDoc(doc(db, 'bookings', booking.id), {
        payments: nextPayments,
        paymentStatus: nextPaymentStatus,
      });
      await invalidateAllBookingQueries();
      toast.info(
        tx(
          `${payment.stageName} marked as rejected. Renter can resubmit.`,
          `${payment.stageName} ditolak. Penyewa dapat mengunggah ulang.`
        )
      );
      setRejectTarget(null);
      setRejectReason('');
    } catch (error) {
      console.error('Reject installment error:', error);
      toast.error(tx('Failed to reject installment.', 'Gagal menolak bukti termin.'));
    } finally {
      setSavingReject(false);
      setBusyPaymentId(null);
    }
  };

  const handleApprovePayment = async (booking: Booking) => {
    if (!db || !userProfile) return;
    const prevSummary = getBookingPaymentSummary(booking);

    if (booking.payments && booking.payments.length > 0) {
      if (!prevSummary.hasPendingInstallments && prevSummary.remainingAmount > 0) {
        toast.error(
          tx(
            `Remaining balance Rp ${prevSummary.remainingAmount.toLocaleString('id-ID')} is unpaid. Wait for the renter to upload settlement proof.`,
            `Sisa tagihan Rp ${prevSummary.remainingAmount.toLocaleString('id-ID')} belum lunas. Tunggu penyewa mengunggah bukti pelunasan.`
          )
        );
        return;
      }

      setBusyId(booking.id);
      try {
        const nowTs = Timestamp.now();
        const updatedPayments: BookingPayment[] = booking.payments.map((p) =>
          p.status === 'waiting_verification'
            ? { ...p, status: 'verified', verifiedAt: nowTs, verifiedBy: userProfile.uid }
            : p
        );
        const newVerifiedAmount = updatedPayments
          .filter((p) => p.status === 'verified')
          .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        const nextPaymentStatus = computeNextPaymentStatus(booking.totalAmount, updatedPayments);
        const isNowPaid = nextPaymentStatus === 'paid';
        const shouldConfirm = newVerifiedAmount > 0;

        await updateDoc(doc(db, 'bookings', booking.id), {
          payments: updatedPayments,
          amountPaid: newVerifiedAmount,
          paymentStatus: nextPaymentStatus,
          ...(shouldConfirm ? { bookingStatus: 'confirmed', paidAt: booking.paidAt ?? nowTs } : {}),
        });
        if (shouldConfirm) {
          await syncAvailabilitySlotStatus(booking.id, 'confirmed');
        }

        await logVerifiedPaymentDelta(
          booking,
          prevSummary.verifiedAmount,
          newVerifiedAmount,
          isNowPaid ? tx('Full Settlement', 'Pelunasan') : tx('Partial Payment', 'Pembayaran Sebagian'),
          booking.paymentProofUrl
        );

        await invalidateAllBookingQueries();
        toast.success(
          isNowPaid
            ? tx(
                `${booking.invoiceNumber} confirmed. Revenue & Deposit Liability logged.`,
                `${booking.invoiceNumber} dikonfirmasi. Pendapatan & Deposit tercatat ke Buku Kas.`
              )
            : tx(
                `DP / installment verified & ${booking.invoiceNumber} confirmed. Remaining balance Rp ${Math.max(0, booking.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} due before completion.`,
                `DP / termin terverifikasi & ${booking.invoiceNumber} dikonfirmasi. Sisa Rp ${Math.max(0, booking.totalAmount - newVerifiedAmount).toLocaleString('id-ID')} wajib dilunasi sebelum selesai.`
              )
        );
      } catch (error) {
        console.error('Approve payment error:', error);
        toast.error(tx('Failed to verify payment.', 'Gagal memverifikasi pembayaran.'));
      } finally {
        setBusyId(null);
      }
      return;
    }

    if (booking.paymentStatus !== 'waiting_verification' && !booking.paymentProofUrl) {
      toast.error(
        tx(
          'No payment proof uploaded by renter yet.',
          'Belum ada bukti pembayaran yang diunggah penyewa.'
        )
      );
      return;
    }

    setBusyId(booking.id);
    try {
      const nowTs = Timestamp.now();
      const verifiedPayment: BookingPayment = {
        id: `legacy_${Date.now()}`,
        stageName: tx('Full Payment', 'Pelunasan'),
        amount: booking.totalAmount,
        proofUrl: booking.paymentProofUrl ?? '',
        status: 'verified',
        uploadedAt: booking.createdAt,
        verifiedAt: nowTs,
        verifiedBy: userProfile.uid,
      };

      await updateDoc(doc(db, 'bookings', booking.id), {
        payments: [verifiedPayment],
        paymentStatus: 'paid',
        bookingStatus: 'confirmed',
        amountPaid: booking.totalAmount,
        paidAt: nowTs,
      });
      await syncAvailabilitySlotStatus(booking.id, 'confirmed');

      await logVerifiedPaymentDelta(
        booking,
        prevSummary.verifiedAmount,
        booking.totalAmount,
        tx('Full Settlement', 'Pelunasan'),
        booking.paymentProofUrl
      );

      await invalidateAllBookingQueries();
      toast.success(
        tx(
          `${booking.invoiceNumber} confirmed. Revenue & Deposit Liability logged.`,
          `${booking.invoiceNumber} dikonfirmasi. Pendapatan & Deposit tercatat ke Buku Kas.`
        )
      );
    } catch (error) {
      console.error('Approve payment error:', error);
      toast.error(tx('Failed to verify payment.', 'Gagal memverifikasi pembayaran.'));
    } finally {
      setBusyId(null);
    }
  };

  const openCancelDialog = (booking: Booking) => {
    const verified = getBookingPaymentSummary(booking).verifiedAmount;
    setCancelTarget(booking);
    setCancelPolicy('full_refund');
    setCancelCustomRefund(verified);
    setCancelPaymentMethod(resolveBookingPaymentMethod(booking));
    setCancelReason('');
  };

  const handleConfirmCancelBooking = async () => {
    if (!cancelTarget || !userProfile) return;
    setSavingCancel(true);
    setBusyId(cancelTarget.id);
    try {
      const { verifiedAmount, totalRefunded } = await cancelBookingOp(
        cancelTarget,
        {
          refundPolicy: cancelPolicy,
          customRefundAmount: cancelCustomRefund,
          reason: cancelReason,
          paymentMethod: cancelPaymentMethod,
        },
        userProfile.uid
      );
      await invalidateAllBookingQueries();
      toast.success(
        verifiedAmount > 0
          ? tx(
              `${cancelTarget.invoiceNumber} cancelled. Refund Rp ${totalRefunded.toLocaleString('id-ID')} posted to Cash Flow & units released.`,
              `${cancelTarget.invoiceNumber} dibatalkan. Refund Rp ${totalRefunded.toLocaleString('id-ID')} dicatat di Buku Kas & unit SN dilepas.`
            )
          : tx(
              `${cancelTarget.invoiceNumber} cancelled. Serial units released.`,
              `${cancelTarget.invoiceNumber} dibatalkan. Unit SN dilepas kembali.`
            )
      );
      setCancelTarget(null);
      setDetailBookingId((cur) => (cur === cancelTarget.id ? null : cur));
    } catch (error) {
      console.error('Cancel booking error:', error);
      toast.error(tx('Failed to cancel booking.', 'Gagal membatalkan booking.'));
    } finally {
      setSavingCancel(false);
      setBusyId(null);
    }
  };

  const openPreRentalHandover = (booking: Booking) => {
    setHandoverTarget(booking);
    setHandoverNotes(
      booking.preRentalChecklist?.notes ??
        'Sensor clean, shutter count verified, all batteries charged 100%, optical elements clear.'
    );
    setHandoverPhotosText((booking.preRentalChecklist?.photos ?? []).join('\n'));
  };

  const handleSavePreRental = async (dispatchActiveRent: boolean) => {
    if (!handoverTarget) return;
    setSavingHandover(true);
    try {
      const photos = handoverPhotosText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      await savePreRentalChecklistOp(handoverTarget, {
        notes: handoverNotes,
        photos,
        dispatchActiveRent,
      });
      await invalidateAllBookingQueries();
      toast.success(
        dispatchActiveRent
          ? tx(
              `${handoverTarget.invoiceNumber} dispatched to Active Rent.`,
              `${handoverTarget.invoiceNumber} diserahkan ke status Sedang Disewa.`
            )
          : tx(
              `Pre-rental checklist saved for ${handoverTarget.invoiceNumber}.`,
              `Checklist pra-sewa disimpan untuk ${handoverTarget.invoiceNumber}.`
            )
      );
      setHandoverTarget(null);
    } catch (error) {
      console.error('Pre-rental handover error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to update pre-rental checklist.', 'Gagal memperbarui checklist serah terima.')
      );
    } finally {
      setSavingHandover(false);
    }
  };

  const openOverdueDialog = (booking: Booking, fineAmount: number) => {
    setOverdueTarget({ booking, fineAmount });
    setOverdueAmountInput(String(Math.max(0, Math.round(fineAmount))));
    setOverdueMethod(resolveBookingPaymentMethod(booking));
  };

  const handleConfirmApplyOverdueFine = async () => {
    if (!userProfile || !overdueTarget) return;
    const fineAmount = Math.max(0, Math.round(Number(overdueAmountInput) || 0));
    setSavingOverdue(true);
    setBusyId(overdueTarget.booking.id);
    try {
      await applyOverdueFineOp(
        overdueTarget.booking,
        fineAmount,
        userProfile.uid,
        overdueMethod
      );
      await invalidateAllBookingQueries();
      toast.success(
        tx('Booking flagged OVERDUE and fine recorded.', 'Booking ditandai OVERDUE dan denda tercatat.')
      );
      setOverdueTarget(null);
    } catch (error) {
      console.error('Overdue update error:', error);
      toast.error(tx('Failed to apply overdue fine.', 'Gagal menerapkan denda keterlambatan.'));
    } finally {
      setSavingOverdue(false);
      setBusyId(null);
    }
  };

  const executeCleanReturn = async (booking: Booking) => {
    const bookingTenant = tenantById[booking.tenantId] ?? activeTenant;
    if (!userProfile || !bookingTenant) return;
    setBusyId(booking.id);
    try {
      const { finalOverdueFine } = await completeCleanReturnOp(
        booking,
        bookingTenant,
        userProfile.uid
      );
      await invalidateAllBookingQueries();
      setCleanReturnConfirmTarget(null);
      toast.success(
        finalOverdueFine > 0
          ? tx(
              `${booking.invoiceNumber} completed with overdue fine Rp ${finalOverdueFine.toLocaleString('id-ID')} posted to Cash Flow.`,
              `${booking.invoiceNumber} selesai dengan denda telat Rp ${finalOverdueFine.toLocaleString('id-ID')} & tercatat ke Buku Kas.`
            )
          : tx(
              `${booking.invoiceNumber} completed. Units returned to available & deposit refunded.`,
              `${booking.invoiceNumber} selesai. Unit kembali tersedia & deposit direfund.`
            )
      );
    } catch (error) {
      console.error('Clean return error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to complete clean return.', 'Gagal menyelesaikan pengembalian.')
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleCleanReturn = (booking: Booking) => {
    if (booking.logisticsType === 'delivery' && booking.courierStatus !== 'returned') {
      setCleanReturnConfirmTarget(booking);
      return;
    }
    void executeCleanReturn(booking);
  };

  const openRollbackDialog = (booking: Booking) => {
    const targets = getAllowedRollbackTargets(booking);
    if (targets.length === 0) return;
    setRollbackTarget(booking);
    setRollbackToStatus(targets[0]);
    setRollbackCourierStatus('pickup_scheduled');
    setRollbackCleanupTx(
      booking.bookingStatus === 'completed' ||
        booking.bookingStatus === 'cancelled' ||
        booking.bookingStatus === 'overdue'
    );
    setRollbackReason('');
  };

  const handleConfirmRollback = async () => {
    if (!userProfile || !rollbackTarget || userProfile.role !== 'superadmin') return;
    setSavingRollback(true);
    setBusyId(rollbackTarget.id);
    try {
      const { removedTransactions } = await rollbackBookingStatusOp(
        rollbackTarget,
        {
          targetStatus: rollbackToStatus,
          cleanupSettlementTransactions: rollbackCleanupTx,
          targetCourierStatus: rollbackCourierStatus,
          reason: rollbackReason,
        },
        userProfile.uid
      );
      await invalidateAllBookingQueries();
      toast.success(
        tx(
          `${rollbackTarget.invoiceNumber} rolled back to "${rollbackToStatus}"${removedTransactions > 0 ? ` (${removedTransactions} settlement entries cleaned)` : ''}.`,
          `${rollbackTarget.invoiceNumber} di-rollback ke "${rollbackToStatus}"${removedTransactions > 0 ? ` (${removedTransactions} entri penyelesaian dibersihkan)` : ''}.`
        )
      );
      setRollbackTarget(null);
    } catch (error) {
      console.error('Rollback error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to rollback booking status.', 'Gagal melakukan rollback status booking.')
      );
    } finally {
      setSavingRollback(false);
      setBusyId(null);
    }
  };

  const openDamageAssessment = (booking: Booking) => {
    setDamageTarget(booking);
    const initial: Record<
      string,
      { selected: boolean; severity: DamageReport['severity']; repairCost: number; description: string }
    > = {};
    booking.items.forEach((item, idx) => {
      initial[item.unitId] = {
        selected: idx === 0,
        severity: 'minor',
        repairCost: 500000,
        description: '',
      };
    });
    setDamageEntries(initial);
    setDamageIncludeOverdue(true);
    setDamagePaymentMethod(resolveBookingPaymentMethod(booking));
    setDamagePhotosText('');
  };

  const handleSubmitDamageReport = async () => {
    if (!userProfile || !damageTarget) return;
    const selectedEntries: DamageReportUnitEntry[] = damageTarget.items
      .filter((item) => damageEntries[item.unitId]?.selected)
      .map((item) => {
        const entry = damageEntries[item.unitId];
        return {
          unitId: item.unitId,
          severity: entry.severity,
          repairCost: Math.max(0, Number(entry.repairCost) || 0),
          description: entry.description,
        };
      });

    if (selectedEntries.length === 0) {
      toast.error(
        tx(
          'Select at least one damaged physical unit.',
          'Pilih minimal satu unit fisik yang mengalami kerusakan.'
        )
      );
      return;
    }

    setSavingDamage(true);
    try {
      const evidencePhotos = damagePhotosText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const damageTenant = tenantById[damageTarget.tenantId] ?? activeTenant ?? null;
      await submitDamageReportOp(
        damageTarget,
        damageTenant,
        {
          entries: selectedEntries,
          evidencePhotos,
          includeOverdueFine: damageIncludeOverdue,
          paymentMethod: damagePaymentMethod,
        },
        userProfile.uid
      );
      await invalidateAllBookingQueries();
      toast.success(
        tx(
          `${selectedEntries.length} damage report(s) filed, unit(s) moved to maintenance, and ledger updated.`,
          `${selectedEntries.length} laporan kerusakan dicatat, unit dipindah ke maintenance, dan Buku Kas diperbarui.`
        )
      );
      setDamageTarget(null);
    } catch (error) {
      console.error('Damage report error:', error);
      toast.error(
        error instanceof Error
          ? error.message
          : tx('Failed to file damage report.', 'Gagal mencatat laporan kerusakan.')
      );
    } finally {
      setSavingDamage(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header + Search */}
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-zinc-950">
            {tx('Bookings, Verification & QC Inspections', 'Booking, Verifikasi & Inspeksi QC')}
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            {tx('Scope:', 'Cakupan:')}{' '}
            <span className="font-medium text-zinc-800">
              {isAllTenants ? tx('All Branches', 'Semua Cabang') : activeTenant?.name}
            </span>{' '}
            ·{' '}
            {tx(
              'Click any booking to verify payment, log pre-rental handover, process returns, or file damage reports.',
              'Klik booking mana saja untuk verifikasi bayar, inspeksi serah terima pra-sewa, pengembalian, atau laporan kerusakan.'
            )}
          </p>
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-zinc-400"
            strokeWidth={1.5}
          />
          <Input
            placeholder={tx('Search invoice, renter, SN...', 'Cari invoice, penyewa, SN...')}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="h-8 bg-white pl-8 text-xs"
          />
        </div>
      </div>

      {/* Filter Tabs (including Damage Reports) */}
      <Tabs
        value={statusFilter}
        onValueChange={(v) => {
          setStatusFilter(v as BookingsTabFilter);
          setPage(1);
        }}
      >
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="all" className="text-xs">
            {tx('All', 'Semua')} ({bookings.length})
          </TabsTrigger>
          <TabsTrigger value="waiting_verification" className="text-xs">
            {tx('Verify', 'Verifikasi')} ({counts.waiting_verification})
          </TabsTrigger>
          <TabsTrigger value="pending_payment" className="text-xs">
            {tx('Pending', 'Menunggu')} ({counts.pending_payment})
          </TabsTrigger>
          <TabsTrigger value="confirmed" className="text-xs">
            {tx('Handover', 'Serah Terima')} ({counts.confirmed})
          </TabsTrigger>
          <TabsTrigger value="active_rent" className="text-xs">
            {tx('Active', 'Aktif')} ({counts.active_rent})
          </TabsTrigger>
          <TabsTrigger value="overdue" className="text-xs">
            {tx('Overdue', 'Telat')} ({counts.overdue})
          </TabsTrigger>
          <TabsTrigger value="completed" className="text-xs">
            {tx('Completed', 'Selesai')} ({counts.completed})
          </TabsTrigger>
          <TabsTrigger value="cancelled" className="text-xs">
            {tx('Cancelled', 'Batal')} ({counts.cancelled})
          </TabsTrigger>
          <TabsTrigger value="damage_reports" className="text-xs">
            {tx('Damage Reports', 'Kerusakan')} ({damageReports.length})
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* Main Content: Damage Reports View OR Compact Bookings Table */}
      {statusFilter === 'damage_reports' ? (
        filteredDamageReports.length === 0 ? (
          <EmptyState
            icon={ShieldAlert}
            title={tx('No damage incidents filed', 'Belum ada laporan kerusakan')}
            description={tx(
              'Post-rental damage assessments and deposit deductions filed from any booking will appear here.',
              'Penilaian kerusakan pasca-sewa dan pemotongan deposit dari booking akan tercatat di sini.'
            )}
          />
        ) : (
          <div className="space-y-3">
            {filteredDamageReports.map((rep) => {
              const linked = bookingsById[rep.bookingId];
              const renter = linked ? rentersById[linked.userId] : null;
              const affectedItem = linked?.items.find((i) => i.unitId === rep.unitId);
              return (
                <Card
                  key={rep.id}
                  role={linked ? 'button' : undefined}
                  tabIndex={linked ? 0 : undefined}
                  onClick={() => linked && setDetailBookingId(linked.id)}
                  className={`shadow-none transition-colors ${
                    linked ? 'cursor-pointer hover:border-zinc-400' : ''
                  }`}
                >
                  <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-xs">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge status="damaged" label={rep.severity.toUpperCase()} />
                        <span className="font-mono font-semibold text-zinc-950">
                          {linked?.invoiceNumber ?? rep.bookingId}
                        </span>
                        {renter ? (
                          <span className="text-zinc-600">· {renter.displayName}</span>
                        ) : null}
                        {affectedItem ? (
                          <SerialNumberTag serialNumber={affectedItem.serialNumber} />
                        ) : null}
                      </div>
                      <p className="text-zinc-800">{rep.description}</p>
                    </div>
                    <div className="text-right font-mono text-[11px]">
                      <p className="font-semibold text-zinc-950">
                        {tx('Repair:', 'Perbaikan:')} <CurrencyText amount={rep.repairCost} />
                      </p>
                      <p className="text-zinc-500">
                        {tx('From Deposit:', 'Potong Deposit:')}{' '}
                        <CurrencyText amount={rep.deductedFromDeposit} />
                      </p>
                      {rep.extraFineAmount > 0 ? (
                        <p className="text-red-700">
                          {tx('Extra Fine:', 'Denda Tambahan:')}{' '}
                          <CurrencyText amount={rep.extraFineAmount} />
                        </p>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )
      ) : isLoading ? (
        <div className="rounded-md border border-zinc-200 bg-white p-8 text-center font-mono text-xs text-zinc-400">
          {tx('LOADING BOOKING QUEUE...', 'MEMUAT ANTREAN BOOKING...')}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={CalendarClock}
          title={tx('No matching bookings', 'Tidak ada booking yang cocok')}
          description={tx(
            'Try switching the status tab or clearing your search filter.',
            'Coba ubah tab status atau hapus kata kunci pencarian.'
          )}
        />
      ) : (
        <div className="space-y-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{tx('Booking & Renter', 'Booking & Penyewa')}</TableHead>
                <TableHead>{tx('Gear & Serial', 'Alat & SN')}</TableHead>
                <TableHead>{tx('Logistics', 'Logistik')}</TableHead>
                <TableHead className="text-right">{tx('Total', 'Total')}</TableHead>
                <TableHead>{tx('Status', 'Status')}</TableHead>
                <TableHead className="text-right">{tx('Actions', 'Aksi')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {paginated.map((b) => {
                const renter = rentersById[b.userId];
                const branch = tenantById[b.tenantId];
                const firstItem = b.items[0];
                const extraCount = Math.max(0, b.items.length - 1);
                const canVerify =
                  b.bookingStatus === 'pending_payment' ||
                  b.bookingStatus === 'waiting_verification';
                const paySummary = getBookingPaymentSummary(b);
                const canVerifyNow =
                  canVerify &&
                  (paySummary.payments.length > 0
                    ? paySummary.hasPendingInstallments
                    : b.paymentStatus === 'waiting_verification');
                const expiry = getPaymentExpiryInfo(b, settings.paymentExpiryHours, nowMs);

                return (
                  <TableRow
                    key={b.id}
                    onClick={() => setDetailBookingId(b.id)}
                    className="group cursor-pointer"
                  >
                    <TableCell className="py-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-zinc-950">
                          {b.invoiceNumber}
                        </span>
                        {b.membershipTier === 'premium' ? <MembershipBadge tier="premium" /> : null}
                      </div>
                      <p className="mt-0.5 truncate text-xs font-medium text-zinc-700">
                        {renter?.displayName ?? b.userId}
                        {isAllTenants && branch ? (
                          <span className="font-normal text-zinc-400"> · {branch.name}</span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 whitespace-nowrap font-mono text-[10px] text-zinc-400">
                        {formatCompactDate(b.startDate)} → {formatCompactDate(b.endDate)}
                      </p>
                    </TableCell>

                    <TableCell className="py-3">
                      {firstItem ? (
                        <div className="space-y-1">
                          <p className="max-w-[210px] truncate text-xs font-medium text-zinc-900">
                            {firstItem.equipmentName}
                          </p>
                          <div className="flex items-center gap-1.5">
                            <SerialNumberTag serialNumber={firstItem.serialNumber} />
                            {extraCount > 0 ? (
                              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-zinc-600">
                                +{extraCount} {tx('more', 'lagi')}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <span className="text-xs text-zinc-400">—</span>
                      )}
                    </TableCell>

                    <TableCell className="py-3">
                      <div className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-zinc-700">
                        {b.logisticsType === 'delivery' ? (
                          <Truck className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.5} />
                        ) : (
                          <Store className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.5} />
                        )}
                        <span>
                          {b.logisticsType === 'delivery'
                            ? tx('Delivery', 'Antar-Jemput')
                            : tx('Self-Pickup', 'Ambil Sendiri')}
                        </span>
                      </div>
                      {b.logisticsType === 'delivery' ? (
                        <p className="mt-0.5 max-w-[155px] truncate text-[11px] text-zinc-400">
                          {b.deliveryDistanceKm ? `${b.deliveryDistanceKm} km` : ''}
                          {b.deliveryDistanceKm && b.deliveryAddress ? ' · ' : ''}
                          {b.deliveryAddress ?? ''}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-[11px] text-zinc-400">
                          {tx('At branch counter', 'Di loket cabang')}
                        </p>
                      )}
                    </TableCell>

                    <TableCell className="whitespace-nowrap py-3 text-right">
                      <div className="text-xs font-semibold text-zinc-950">
                        <CurrencyText amount={b.totalAmount} />
                      </div>
                      {paySummary.payments.length > 0 && !paySummary.isFullyPaid ? (
                        <div className="mt-0.5 font-mono text-[10px] text-amber-700">
                          {tx('Paid', 'Masuk')}: <CurrencyText amount={paySummary.verifiedAmount} />
                        </div>
                      ) : (
                        <div className="mt-0.5 text-[10.5px] text-zinc-500">
                          {tx('Dep', 'Dep')}: <CurrencyText amount={b.deposit} />
                        </div>
                      )}
                      {b.paymentProofUrl ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setReceiptPreview({
                              url: b.paymentProofUrl!,
                              label: `${tx('Transfer Receipt', 'Bukti Transfer')} — ${b.invoiceNumber}`,
                            });
                          }}
                          className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-medium text-zinc-600 hover:text-zinc-950 hover:underline"
                        >
                          <Eye className="h-2.5 w-2.5" strokeWidth={1.5} />
                          {paySummary.payments.length > 1
                            ? tx(`${paySummary.payments.length} receipts`, `${paySummary.payments.length} bukti`)
                            : tx('Receipt', 'Bukti')}
                        </button>
                      ) : null}
                    </TableCell>

                    <TableCell className="whitespace-nowrap py-3">
                      <div className="flex flex-col items-start gap-1">
                        <StatusBadge status={b.bookingStatus} />
                        {paySummary.hasUnresolvedRejection ? (
                          <span className="font-mono text-[10px] font-semibold text-red-600">
                            {tx('Payment Rejected', 'Pembayaran Ditolak')}
                          </span>
                        ) : (
                          <span className="font-mono text-[10px] text-zinc-400">
                            {formatPaymentLabel(b.paymentStatus, tx)}
                            {b.bookingStatus === 'confirmed' && b.preRentalChecklist?.confirmedByUserAt
                              ? ` · ${tx('QC OK', 'QC OK')}`
                              : ''}
                          </span>
                        )}
                        {expiry.applies ? (
                          <span
                            className={`inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                              expiry.isUrgent
                                ? 'border-amber-300 bg-amber-50 text-amber-800'
                                : 'border-zinc-200 bg-zinc-50 text-zinc-600'
                            }`}
                          >
                            <Clock className="h-2.5 w-2.5" strokeWidth={1.5} />
                            {tx(expiry.labelEn, expiry.labelId)}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>

                    <TableCell
                      className="whitespace-nowrap py-3 text-right"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="inline-flex items-center justify-end gap-1">
                        {canVerifyNow ? (
                          <Button
                            size="sm"
                            className="h-7 px-2.5 text-[11px]"
                            disabled={busyId === b.id}
                            onClick={() => void handleApprovePayment(b)}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                            {tx('Verify', 'Verifikasi')}
                          </Button>
                        ) : null}
                        {canVerify ? (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-red-600 hover:bg-red-50 hover:text-red-700"
                            disabled={busyId === b.id}
                            onClick={() => openCancelDialog(b)}
                            title={tx('Cancel booking', 'Batalkan booking')}
                          >
                            <XCircle className="h-3.5 w-3.5" strokeWidth={1.5} />
                          </Button>
                        ) : null}
                        {b.bookingStatus !== 'cancelled' &&
                        b.bookingStatus !== 'completed' &&
                        paySummary.remainingAmount > 0 ? (
                          <Button
                            size="icon"
                            variant="outline"
                            className="h-7 w-7"
                            disabled={busyId === b.id}
                            onClick={() => openDirectPaymentDialog(b)}
                            title={tx('Record payment directly', 'Catat pembayaran langsung')}
                          >
                            <Banknote className="h-3.5 w-3.5" strokeWidth={1.5} />
                          </Button>
                        ) : null}
                        <Button
                          variant="outline"
                          size="icon"
                          className="h-7 w-7"
                          onClick={() =>
                            void generateInvoicePdf({
                              booking: b,
                              tenant: branch ?? activeTenant,
                              renter: renter ?? null,
                            })
                          }
                          title={tx('Download Invoice PNG', 'Unduh Invoice PNG')}
                        >
                          <FileDown className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-zinc-400 group-hover:text-zinc-900"
                          onClick={() => setDetailBookingId(b.id)}
                          title={tx('Open Details & QC Actions', 'Buka Detail & Aksi QC')}
                        >
                          <ChevronRight className="h-4 w-4" strokeWidth={1.5} />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          {totalPages > 1 ? (
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>
                {tx(
                  `Showing ${(safePage - 1) * PAGE_SIZE + 1}–${Math.min(
                    safePage * PAGE_SIZE,
                    filtered.length
                  )} of ${filtered.length} bookings`,
                  `Menampilkan ${(safePage - 1) * PAGE_SIZE + 1}–${Math.min(
                    safePage * PAGE_SIZE,
                    filtered.length
                  )} dari ${filtered.length} booking`
                )}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {tx('Prev', 'Sebelumnya')}
                </Button>
                <span className="px-2 font-mono text-[11px] text-zinc-700">
                  {safePage} / {totalPages}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  {tx('Next', 'Berikutnya')}
                  <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      <ImagePreviewModal
        open={Boolean(receiptPreview)}
        onOpenChange={(open) => !open && setReceiptPreview(null)}
        images={receiptPreview ? [receiptPreview] : []}
        title={tx('Payment Proof Verification', 'Verifikasi Bukti Pembayaran')}
      />

      {/* Unified Booking Detail + Pre-Rental & Post-Rental Inspection Actions */}
      {(() => {
        const selectedBooking = bookings.find((b) => b.id === detailBookingId) ?? null;
        const selectedTenant = selectedBooking
          ? tenantById[selectedBooking.tenantId] ?? activeTenant
          : activeTenant;
        const selectedPaySummary = selectedBooking
          ? getBookingPaymentSummary(selectedBooking)
          : null;
        const canVerify =
          selectedBooking?.bookingStatus === 'pending_payment' ||
          selectedBooking?.bookingStatus === 'waiting_verification';
        const canVerifySelectedNow =
          Boolean(canVerify && selectedBooking && selectedPaySummary) &&
          ((selectedPaySummary?.payments.length ?? 0) > 0
            ? Boolean(selectedPaySummary?.hasPendingInstallments)
            : selectedBooking?.paymentStatus === 'waiting_verification');
        const hasUnpaidBase = Boolean(selectedPaySummary && !selectedPaySummary.isBaseFullyPaid);
        const hasAnyPayment = Boolean(
          selectedPaySummary &&
            (selectedPaySummary.verifiedAmount > 0 || selectedPaySummary.isBaseFullyPaid)
        );
        const canRecordDirectPayment = Boolean(
          selectedBooking &&
            selectedPaySummary &&
            selectedBooking.bookingStatus !== 'cancelled' &&
            selectedBooking.bookingStatus !== 'completed' &&
            selectedPaySummary.remainingAmount > 0
        );
        const isConfirmed = selectedBooking?.bookingStatus === 'confirmed';
        const isReadyForHandover = Boolean(
          selectedBooking &&
            (isConfirmed ||
              (canVerify &&
                !canVerifySelectedNow &&
                (selectedPaySummary?.verifiedAmount ?? 0) > 0))
        );
        const isActiveOrOverdue =
          selectedBooking?.bookingStatus === 'active_rent' ||
          selectedBooking?.bookingStatus === 'overdue';
        const overdueCalc =
          selectedBooking && isActiveOrOverdue
            ? calculateOverdueFine(selectedBooking, selectedTenant)
            : null;
        const isSuperAdmin = userProfile?.role === 'superadmin';
        const rollbackTargets =
          isSuperAdmin && selectedBooking ? getAllowedRollbackTargets(selectedBooking) : [];

        const hasActions = Boolean(
          selectedBooking &&
            (canVerify ||
              canRecordDirectPayment ||
              isReadyForHandover ||
              isActiveOrOverdue ||
              rollbackTargets.length > 0)
        );

        return (
          <BookingDetailModal
            open={Boolean(selectedBooking)}
            onOpenChange={(open) => !open && setDetailBookingId(null)}
            booking={selectedBooking}
            tenant={selectedTenant}
            renter={selectedBooking ? rentersById[selectedBooking.userId] ?? null : null}
            onVerifyInstallment={(b, p) => void handleVerifyInstallment(b, p)}
            onRejectInstallment={(b, p) => openRejectInstallmentDialog(b, p)}
            busyPaymentId={busyPaymentId}
            footerActions={
              selectedBooking && hasActions ? (
                <>
                  {canVerify ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 whitespace-nowrap text-xs text-red-600 hover:bg-red-50 hover:text-red-700"
                        disabled={busyId === selectedBooking.id}
                        onClick={() => openCancelDialog(selectedBooking)}
                      >
                        <XCircle className="h-3.5 w-3.5" strokeWidth={1.5} />
                        {tx('Cancel', 'Batalkan')}
                      </Button>
                      {canVerifySelectedNow ? (
                        <Button
                          size="sm"
                          className="h-8 whitespace-nowrap text-xs"
                          disabled={busyId === selectedBooking.id}
                          onClick={() => void handleApprovePayment(selectedBooking)}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                          {tx('Verify & Confirm', 'Verifikasi & Konfirmasi')}
                        </Button>
                      ) : null}
                      {canRecordDirectPayment && !isReadyForHandover ? (
                        <Button
                          size="sm"
                          variant={canVerifySelectedNow ? 'outline' : 'default'}
                          className="h-8 whitespace-nowrap text-xs"
                          disabled={busyId === selectedBooking.id}
                          onClick={() => openDirectPaymentDialog(selectedBooking)}
                        >
                          <Banknote className="h-3.5 w-3.5" strokeWidth={1.5} />
                          {tx('Record Payment', 'Catat Pembayaran')}
                        </Button>
                      ) : null}
                    </>
                  ) : null}

                  {canRecordDirectPayment && (isReadyForHandover || !canVerify) ? (
                    <Button
                      size="sm"
                      variant={isReadyForHandover ? 'outline' : 'default'}
                      className="h-8 whitespace-nowrap text-xs"
                      disabled={busyId === selectedBooking.id}
                      onClick={() => openDirectPaymentDialog(selectedBooking)}
                    >
                      <Banknote className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {tx('Record Payment', 'Catat Pembayaran')}
                    </Button>
                  ) : null}

                  {isReadyForHandover ? (
                    <Button
                      size="sm"
                      className="h-8 whitespace-nowrap text-xs"
                      disabled={!hasAnyPayment}
                      onClick={() => openPreRentalHandover(selectedBooking)}
                    >
                      <ClipboardCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {tx('Inspect & Dispatch', 'Inspeksi & Serahkan')}
                    </Button>
                  ) : null}

                  {isActiveOrOverdue ? (
                    <>
                      {overdueCalc?.isOverdue && selectedBooking.bookingStatus !== 'overdue' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 whitespace-nowrap border-red-200 bg-white text-xs text-red-600 hover:bg-red-50 hover:text-red-700"
                          disabled={busyId === selectedBooking.id}
                          onClick={() =>
                            openOverdueDialog(selectedBooking, overdueCalc.estimatedFine)
                          }
                        >
                          <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.5} />
                          {tx('Flag Overdue', 'Tandai Overdue')}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 whitespace-nowrap text-xs text-red-600 hover:bg-red-50 hover:text-red-700"
                        disabled={busyId === selectedBooking.id || hasUnpaidBase}
                        title={
                          hasUnpaidBase
                            ? tx(
                                'Settle remaining balance before completing booking',
                                'Lunasi sisa tagihan terlebih dahulu sebelum menyelesaikan booking'
                              )
                            : undefined
                        }
                        onClick={() => openDamageAssessment(selectedBooking)}
                      >
                        <ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.5} />
                        {tx('Report Damage', 'Lapor Kerusakan')}
                      </Button>
                      <Button
                        size="sm"
                        className="h-8 whitespace-nowrap text-xs"
                        disabled={busyId === selectedBooking.id || hasUnpaidBase}
                        title={
                          hasUnpaidBase
                            ? tx(
                                'Settle remaining balance before completing booking',
                                'Lunasi sisa tagihan terlebih dahulu sebelum menyelesaikan booking'
                              )
                            : undefined
                        }
                        onClick={() => handleCleanReturn(selectedBooking)}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                        {overdueCalc?.isOverdue && selectedBooking.overdueFine === 0
                          ? tx('Return + Fine', 'Kembali + Denda')
                          : tx('Return & Refund', 'Kembali & Refund')}
                      </Button>
                    </>
                  ) : null}

                  {isSuperAdmin && rollbackTargets.length > 0 ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 whitespace-nowrap border-zinc-300 text-xs text-zinc-700 hover:bg-zinc-100 hover:text-zinc-950"
                      disabled={busyId === selectedBooking.id}
                      onClick={() => openRollbackDialog(selectedBooking)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Rollback
                    </Button>
                  ) : null}
                </>
              ) : undefined
            }
          />
        );
      })()}

      {/* Pre-Rental Handover Modal */}
      <Dialog
        open={Boolean(handoverTarget)}
        onOpenChange={(o) => !o && !savingHandover && setHandoverTarget(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {tx('Pre-Rental Handover', 'Serah Terima Pra-Sewa')} — {handoverTarget?.invoiceNumber}
            </DialogTitle>
            <DialogDescription>
              {tx(
                'Log baseline gear condition before handing over serialized equipment.',
                'Catat kondisi awal perangkat sebelum menyerahkan unit bernomor seri.'
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>
                {tx(
                  'Handover Condition Notes & Accessories Check',
                  'Catatan Kondisi & Kelengkapan Aksesoris'
                )}
              </Label>
              <Textarea
                value={handoverNotes}
                onChange={(e) => setHandoverNotes(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>
                {tx(
                  'Handover Photo URLs (one per line, optional)',
                  'URL Foto Serah Terima (satu per baris, opsional)'
                )}
              </Label>
              <Textarea
                placeholder="https://..."
                value={handoverPhotosText}
                onChange={(e) => setHandoverPhotosText(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingHandover}
              onClick={() => void handleSavePreRental(false)}
            >
              {tx('Save Checklist Only', 'Simpan Checklist Saja')}
            </Button>
            <Button disabled={savingHandover} onClick={() => void handleSavePreRental(true)}>
              {tx('Save & Start Active Rent', 'Simpan & Mulai Masa Sewa')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Post-Rental Multi-Unit Damage + Overdue Assessment Modal */}
      <Dialog
        open={Boolean(damageTarget)}
        onOpenChange={(o) => !o && !savingDamage && setDamageTarget(null)}
      >
        <DialogContent className="max-h-[88vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {tx('Post-Rental Damage Assessment', 'Penilaian Kerusakan Pasca-Sewa')}
            </DialogTitle>
            <DialogDescription>
              {damageTarget?.invoiceNumber} · {tx('Deposit held:', 'Deposit ditahan:')}{' '}
              <CurrencyText amount={damageTarget?.deposit ?? 0} />
            </DialogDescription>
          </DialogHeader>

          {damageTarget
            ? (() => {
                const damageTenant = tenantById[damageTarget.tenantId] ?? activeTenant ?? null;
                const overdueCalc = calculateOverdueFine(damageTarget, damageTenant, new Date());
                const assessedOverdue =
                  damageTarget.overdueFine > 0
                    ? damageTarget.overdueFine
                    : damageIncludeOverdue && overdueCalc.isOverdue
                      ? overdueCalc.estimatedFine
                      : 0;
                const totalRepair = damageTarget.items.reduce((sum, item) => {
                  const st = damageEntries[item.unitId];
                  return st?.selected ? sum + Math.max(0, Number(st.repairCost) || 0) : sum;
                }, 0);
                const combinedFine = totalRepair + assessedOverdue;
                const deductedFromDeposit = Math.min(combinedFine, damageTarget.deposit);
                const remainingDepositRefund = Math.max(
                  0,
                  damageTarget.deposit - deductedFromDeposit
                );
                const extraFineBilled = Math.max(0, combinedFine - damageTarget.deposit);

                return (
                  <div className="space-y-3">
                    <div className="space-y-2">
                      <Label>
                        {tx(
                          'Select Damaged Physical Unit(s) & Cost',
                          'Pilih Unit Fisik Terdampak & Biaya Perbaikan'
                        )}
                      </Label>
                      <div className="space-y-2">
                        {damageTarget.items.map((item) => {
                          const entry = damageEntries[item.unitId] ?? {
                            selected: false,
                            severity: 'minor' as DamageReport['severity'],
                            repairCost: 500000,
                            description: '',
                          };
                          return (
                            <div
                              key={item.unitId}
                              className={`rounded-md border p-3 text-xs transition-colors ${
                                entry.selected
                                  ? 'border-red-200 bg-red-50/40'
                                  : 'border-zinc-200 bg-zinc-50/50'
                              }`}
                            >
                              <label className="flex cursor-pointer items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <input
                                    type="checkbox"
                                    checked={entry.selected}
                                    onChange={(e) =>
                                      setDamageEntries((prev) => ({
                                        ...prev,
                                        [item.unitId]: { ...entry, selected: e.target.checked },
                                      }))
                                    }
                                    className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
                                  />
                                  <span className="font-medium text-zinc-950">
                                    {item.equipmentName}
                                  </span>
                                </div>
                                <SerialNumberTag serialNumber={item.serialNumber} />
                              </label>

                              {entry.selected ? (
                                <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-12">
                                  <div className="sm:col-span-4">
                                    <Select
                                      value={entry.severity}
                                      onValueChange={(v) =>
                                        setDamageEntries((prev) => ({
                                          ...prev,
                                          [item.unitId]: {
                                            ...entry,
                                            severity: v as DamageReport['severity'],
                                          },
                                        }))
                                      }
                                    >
                                      <SelectTrigger className="h-8 bg-white text-xs">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="minor">
                                          {tx('Minor', 'Ringan')}
                                        </SelectItem>
                                        <SelectItem value="major">
                                          {tx('Major', 'Berat')}
                                        </SelectItem>
                                        <SelectItem value="total_loss">
                                          {tx('Total Loss', 'Hilang / Total')}
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </div>
                                  <div className="sm:col-span-4">
                                    <Input
                                      type="number"
                                      min={0}
                                      className="h-8 bg-white font-mono text-xs"
                                      placeholder={tx('Repair Cost', 'Biaya Perbaikan')}
                                      value={entry.repairCost}
                                      onChange={(e) =>
                                        setDamageEntries((prev) => ({
                                          ...prev,
                                          [item.unitId]: {
                                            ...entry,
                                            repairCost: Number(e.target.value),
                                          },
                                        }))
                                      }
                                    />
                                  </div>
                                  <div className="sm:col-span-4">
                                    <Input
                                      className="h-8 bg-white text-xs"
                                      placeholder={tx('Damage note...', 'Catatan kerusakan...')}
                                      value={entry.description}
                                      onChange={(e) =>
                                        setDamageEntries((prev) => ({
                                          ...prev,
                                          [item.unitId]: { ...entry, description: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {overdueCalc.isOverdue && damageTarget.overdueFine === 0 ? (
                      <label className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-950">
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={damageIncludeOverdue}
                            onChange={(e) => setDamageIncludeOverdue(e.target.checked)}
                            className="h-4 w-4 rounded border-amber-400 accent-zinc-900"
                          />
                          <span>
                            {tx(
                              `Include late return overdue fine (+${overdueCalc.billableLateHours}h)`,
                              `Sertakan denda keterlambatan (+${overdueCalc.billableLateHours} jam)`
                            )}
                          </span>
                        </span>
                        <CurrencyText
                          amount={overdueCalc.estimatedFine}
                          className="font-mono font-semibold"
                        />
                      </label>
                    ) : null}

                    <div className="space-y-1 rounded-md border border-zinc-200 bg-zinc-50 p-3 font-mono text-[11px]">
                      <div className="flex justify-between">
                        <span className="text-zinc-500">
                          {tx('Total Repair Cost', 'Total Biaya Perbaikan')}
                        </span>
                        <CurrencyText amount={totalRepair} />
                      </div>
                      {assessedOverdue > 0 ? (
                        <div className="flex justify-between text-amber-800">
                          <span>{tx('Overdue Fine', 'Denda Overdue')}</span>
                          <CurrencyText amount={assessedOverdue} />
                        </div>
                      ) : null}
                      <div className="flex justify-between border-t border-zinc-200 pt-1">
                        <span className="text-zinc-500">
                          {tx('Deducted from Deposit', 'Potong Deposit')}
                        </span>
                        <CurrencyText amount={deductedFromDeposit} />
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">
                          {tx('Remaining Deposit Refund', 'Sisa Refund Deposit')}
                        </span>
                        <CurrencyText
                          amount={remainingDepositRefund}
                          className="text-emerald-700"
                        />
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">
                          {tx('Extra Fine Billed', 'Tagihan Denda Tambahan')}
                        </span>
                        <CurrencyText amount={extraFineBilled} className="text-red-700" />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label>
                        {tx(
                          'Fine & Refund Settlement Method',
                          'Metode Pembayaran Denda & Refund'
                        )}
                      </Label>
                      <Select
                        value={damagePaymentMethod}
                        onValueChange={(v) =>
                          setDamagePaymentMethod(v as Transaction['paymentMethod'])
                        }
                      >
                        <SelectTrigger className="h-8 bg-white text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="bank_transfer">
                            {tx('Bank Transfer', 'Transfer Bank')}
                          </SelectItem>
                          <SelectItem value="cash">
                            {tx('Cash', 'Tunai')}
                          </SelectItem>
                          <SelectItem value="qris">QRIS</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1">
                      <Label>
                        {tx(
                          'Evidence Photo URLs (one per line, optional)',
                          'URL Foto Bukti Kerusakan (satu per baris, opsional)'
                        )}
                      </Label>
                      <Textarea
                        placeholder="https://..."
                        value={damagePhotosText}
                        onChange={(e) => setDamagePhotosText(e.target.value)}
                      />
                    </div>
                  </div>
                );
              })()
            : null}

          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingDamage}
              onClick={() => setDamageTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              variant="destructive"
              disabled={savingDamage}
              onClick={() => void handleSubmitDamageReport()}
            >
              {savingDamage
                ? tx('Submitting...', 'Menyimpan...')
                : tx('File Damage Report & Settle', 'Simpan Laporan & Selesaikan')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel Booking & DP / Payment Refund Policy Modal */}
      <Dialog
        open={Boolean(cancelTarget)}
        onOpenChange={(o) => !o && !savingCancel && setCancelTarget(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {tx('Cancel Booking', 'Batalkan Booking')} — {cancelTarget?.invoiceNumber}
            </DialogTitle>
            <DialogDescription>
              {tx(
                'Release reserved serial units and settle any verified DP / payment in Cash Flow.',
                'Melepas unit SN terpesan serta menyelesaikan status DP / pembayaran terverifikasi ke Buku Kas.'
              )}
            </DialogDescription>
          </DialogHeader>

          {cancelTarget
            ? (() => {
                const verifiedAmount = getBookingPaymentSummary(cancelTarget).verifiedAmount;
                return (
                  <div className="space-y-3 text-xs">
                    {verifiedAmount > 0 ? (
                      <div className="space-y-2.5 rounded-md border border-zinc-200 bg-zinc-50 p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-zinc-600">
                            {tx('Verified Funds Received', 'Dana Terverifikasi Masuk')}
                          </span>
                          <CurrencyText
                            amount={verifiedAmount}
                            className="font-mono font-semibold text-zinc-950"
                          />
                        </div>

                        <div className="space-y-1">
                          <Label className="text-[11px]">
                            {tx('Refund / Forfeit Policy', 'Kebijakan Pengembalian Dana')}
                          </Label>
                          <Select
                            value={cancelPolicy}
                            onValueChange={(v) =>
                              setCancelPolicy(v as 'full_refund' | 'forfeit' | 'custom')
                            }
                          >
                            <SelectTrigger className="h-8 bg-white text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="full_refund">
                                {tx('Full Refund (100%)', 'Kembalikan Penuh (100%)')}
                              </SelectItem>
                              <SelectItem value="forfeit">
                                {tx('Forfeit DP / Non-Refundable', 'DP Hangus (Tanpa Refund)')}
                              </SelectItem>
                              <SelectItem value="custom">
                                {tx('Custom Refund Amount', 'Nominal Refund Kustom')}
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        {cancelPolicy === 'custom' ? (
                          <div className="space-y-1">
                            <Label className="text-[11px]">
                              {tx('Refund Amount (IDR)', 'Nominal Dikembalikan (IDR)')}
                            </Label>
                            <Input
                              type="number"
                              min={0}
                              max={verifiedAmount}
                              className="h-8 bg-white font-mono text-xs"
                              value={cancelCustomRefund}
                              onChange={(e) => setCancelCustomRefund(Number(e.target.value))}
                            />
                          </div>
                        ) : null}

                        <div className="space-y-1">
                          <Label className="text-[11px]">
                            {tx('Refund Method', 'Metode Pengembalian Dana')}
                          </Label>
                          <Select
                            value={cancelPaymentMethod}
                            onValueChange={(v) =>
                              setCancelPaymentMethod(v as Transaction['paymentMethod'])
                            }
                          >
                            <SelectTrigger className="h-8 bg-white text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="bank_transfer">
                                {tx('Bank Transfer', 'Transfer Bank')}
                              </SelectItem>
                              <SelectItem value="cash">
                                {tx('Cash', 'Tunai')}
                              </SelectItem>
                              <SelectItem value="qris">QRIS</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    ) : (
                      <p className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-zinc-600">
                        {tx(
                          'No verified payments recorded yet. Cancelling will release all allocated units immediately.',
                          'Belum ada dana terverifikasi. Pembatalan langsung melepas seluruh unit SN yang dialokasikan.'
                        )}
                      </p>
                    )}

                    <div className="space-y-1">
                      <Label>{tx('Cancellation Reason (Optional)', 'Alasan Pembatalan (Opsional)')}</Label>
                      <Input
                        placeholder={tx(
                          'e.g. Renter rescheduled, transfer timeout...',
                          'Misal: Penyewa batal jadwal, batas waktu transfer habis...'
                        )}
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                    </div>
                  </div>
                );
              })()
            : null}

          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingCancel}
              onClick={() => setCancelTarget(null)}
            >
              {tx('Back', 'Kembali')}
            </Button>
            <Button
              variant="destructive"
              disabled={savingCancel}
              onClick={() => void handleConfirmCancelBooking()}
            >
              {savingCancel
                ? tx('Cancelling...', 'Membatalkan...')
                : tx('Confirm Cancellation', 'Konfirmasi Pembatalan')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Direct Admin Payment Recording Dialog */}
      <Dialog
        open={Boolean(directPayTarget)}
        onOpenChange={(o) => !o && !savingDirectPay && setDirectPayTarget(null)}
      >
        <DialogContent className="flex max-h-[88vh] max-w-lg flex-col gap-0 overflow-hidden p-0">
          <DialogHeader className="shrink-0 border-b border-zinc-200 px-6 py-4 pr-12">
            <DialogTitle>
              {tx('Record Customer Payment', 'Catat Pembayaran Penyewa')} —{' '}
              {directPayTarget?.invoiceNumber}
            </DialogTitle>
            <DialogDescription>
              {tx(
                'Directly record cash, bank transfer, or QRIS installments verified by Admin/Superadmin and sync with Cash Flow.',
                'Catat pembayaran tunai, transfer bank, atau QRIS secara langsung oleh Admin/Superadmin dan sinkronkan ke Buku Kas.'
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="flex-1 overflow-y-auto px-6 py-4">
            {directPayTarget
              ? (() => {
                  const targetSummary = getBookingPaymentSummary(directPayTarget);
                  const maxPayable =
                    targetSummary.remainingAmount > 0
                      ? targetSummary.remainingAmount
                      : directPayTarget.totalAmount;
                  const stagePresets = [
                    tx('Payment 1 (DP)', 'Pembayaran 1 (DP)'),
                    tx('Payment 2', 'Pembayaran 2'),
                    tx('Final Settlement', 'Pelunasan'),
                  ];
                  const dp30Amount = Math.round(directPayTarget.totalAmount * 0.3);
                  const halfAmount = Math.round(maxPayable / 2);
                  const parsedDirectAmount = Math.round(Number(directPayAmount) || 0);

                  return (
                    <div className="space-y-4 text-xs">
                      <div className="grid grid-cols-3 gap-2 rounded-md border border-zinc-200 bg-zinc-50 p-3 font-mono">
                        <div>
                          <p className="text-[10px] uppercase text-zinc-400">
                            {tx('Total Bill', 'Total Tagihan')}
                          </p>
                          <p className="mt-0.5 font-semibold text-zinc-950">
                            <CurrencyText amount={directPayTarget.totalAmount} />
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] uppercase text-zinc-400">
                            {tx('Verified', 'Terverifikasi')}
                          </p>
                          <p className="mt-0.5 font-semibold text-emerald-700">
                            <CurrencyText amount={targetSummary.verifiedAmount} />
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-[10px] uppercase text-zinc-400">
                            {tx('Remaining', 'Sisa Tagihan')}
                          </p>
                          <p className="mt-0.5 font-semibold text-amber-700">
                            <CurrencyText amount={maxPayable} />
                          </p>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <Label>{tx('Payment Stage / Label', 'Tahap / Label Pembayaran')}</Label>
                        <Input
                          value={directPayStage}
                          onChange={(e) => setDirectPayStage(e.target.value)}
                          placeholder={tx('e.g. Final Settlement', 'Misal: Pelunasan')}
                        />
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {stagePresets.map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setDirectPayStage(preset)}
                              className={`rounded border px-2 py-0.5 text-[10.5px] transition-colors ${
                                directPayStage === preset
                                  ? 'border-zinc-900 bg-zinc-900 text-white'
                                  : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-400'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <Label>{tx('Amount Received (IDR)', 'Nominal Diterima (IDR)')}</Label>
                          <div className="flex items-center gap-1">
                            {targetSummary.verifiedAmount === 0 &&
                            dp30Amount > 0 &&
                            dp30Amount < maxPayable ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setDirectPayAmount(String(dp30Amount));
                                  setDirectPayStage(
                                    suggestPaymentStageName(
                                      directPayTarget,
                                      dp30Amount,
                                      maxPayable,
                                      tx
                                    )
                                  );
                                }}
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                                  parsedDirectAmount === dp30Amount
                                    ? 'border-zinc-900 bg-zinc-900 text-white'
                                    : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-400 hover:text-zinc-900'
                                }`}
                              >
                                DP 30%
                              </button>
                            ) : null}
                            {halfAmount > 0 && halfAmount < maxPayable ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setDirectPayAmount(String(halfAmount));
                                  setDirectPayStage(
                                    suggestPaymentStageName(
                                      directPayTarget,
                                      halfAmount,
                                      maxPayable,
                                      tx
                                    )
                                  );
                                }}
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                                  parsedDirectAmount === halfAmount
                                    ? 'border-zinc-900 bg-zinc-900 text-white'
                                    : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-400 hover:text-zinc-900'
                                }`}
                              >
                                50%
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => {
                                setDirectPayAmount(String(maxPayable));
                                setDirectPayStage(
                                  suggestPaymentStageName(
                                    directPayTarget,
                                    maxPayable,
                                    maxPayable,
                                    tx
                                  )
                                );
                              }}
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                                parsedDirectAmount === maxPayable
                                  ? 'border-zinc-900 bg-zinc-900 text-white'
                                  : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-400 hover:text-zinc-900'
                              }`}
                            >
                              {tx('Full Remaining', 'Lunas Penuh')}
                            </button>
                          </div>
                        </div>
                        <Input
                          type="number"
                          min={1000}
                          max={maxPayable}
                          className="font-mono"
                          value={directPayAmount}
                          onChange={(e) => setDirectPayAmount(e.target.value)}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label>{tx('Payment Method', 'Metode Pembayaran')}</Label>
                        <Select
                          value={directPayMethod}
                          onValueChange={(v) =>
                            setDirectPayMethod(v as Transaction['paymentMethod'])
                          }
                        >
                          <SelectTrigger className="h-9 bg-white text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="cash">{tx('Cash', 'Tunai')}</SelectItem>
                            <SelectItem value="bank_transfer">
                              {tx('Bank Transfer', 'Transfer Bank')}
                            </SelectItem>
                            <SelectItem value="qris">QRIS</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1.5">
                        <Label>{tx('Notes (Optional)', 'Catatan Pembayaran (Opsional)')}</Label>
                        <Input
                          placeholder={tx(
                            'e.g. Paid cash directly at Surabaya branch desk',
                            'Misal: Bayar tunai langsung di kasir cabang Surabaya'
                          )}
                          value={directPayNotes}
                          onChange={(e) => setDirectPayNotes(e.target.value)}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label>
                          {tx(
                            'Upload Proof Image (Optional)',
                            'Unggah Foto Bukti / Kwitansi (Opsional)'
                          )}
                        </Label>
                        <Input
                          type="file"
                          accept="image/*"
                          onChange={(e) => setDirectPayFile(e.target.files?.[0] ?? null)}
                        />
                        <Input
                          placeholder={tx(
                            'Or paste receipt image URL (optional)',
                            'Atau tempel URL foto bukti (opsional)'
                          )}
                          value={directPayProofUrl}
                          onChange={(e) => setDirectPayProofUrl(e.target.value)}
                        />
                      </div>
                    </div>
                  );
                })()
              : null}
          </div>

          <DialogFooter className="shrink-0 border-t border-zinc-200 px-6 py-3">
            <Button
              variant="outline"
              disabled={savingDirectPay}
              onClick={() => setDirectPayTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button disabled={savingDirectPay} onClick={() => void handleConfirmDirectPayment()}>
              {savingDirectPay
                ? tx('Saving...', 'Menyimpan...')
                : tx('Save & Verify Payment', 'Simpan & Verifikasi')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Overdue Fine Dialog */}
      <Dialog
        open={Boolean(overdueTarget)}
        onOpenChange={(o) => !o && !savingOverdue && setOverdueTarget(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {tx('Apply Overdue Fine', 'Terapkan Denda Keterlambatan')} —{' '}
              {overdueTarget?.booking.invoiceNumber}
            </DialogTitle>
            <DialogDescription>
              {tx(
                'Confirm the overdue fine amount and settlement payment method before posting to Cash Flow.',
                'Konfirmasi nominal denda keterlambatan dan metode pembayarannya sebelum dicatat ke Buku Kas.'
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="space-y-1">
              <Label>{tx('Overdue Fine Amount (IDR)', 'Nominal Denda Overdue (IDR)')}</Label>
              <Input
                type="number"
                min={0}
                className="font-mono"
                value={overdueAmountInput}
                onChange={(e) => setOverdueAmountInput(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{tx('Payment Method', 'Metode Pembayaran')}</Label>
              <Select
                value={overdueMethod}
                onValueChange={(v) => setOverdueMethod(v as Transaction['paymentMethod'])}
              >
                <SelectTrigger className="h-9 bg-white text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bank_transfer">
                    {tx('Bank Transfer', 'Transfer Bank')}
                  </SelectItem>
                  <SelectItem value="cash">
                    {tx('Cash', 'Tunai')}
                  </SelectItem>
                  <SelectItem value="qris">QRIS</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingOverdue}
              onClick={() => setOverdueTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              variant="destructive"
              disabled={savingOverdue}
              onClick={() => void handleConfirmApplyOverdueFine()}
            >
              {savingOverdue
                ? tx('Saving...', 'Menyimpan...')
                : tx('Confirm Overdue Fine', 'Simpan Denda Overdue')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject Payment Installment Dialog */}
      <Dialog
        open={Boolean(rejectTarget)}
        onOpenChange={(o) => !o && !savingReject && setRejectTarget(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {tx('Reject Payment Proof', 'Tolak Bukti Pembayaran')}
            </DialogTitle>
            <DialogDescription>
              {rejectTarget
                ? `${rejectTarget.booking.invoiceNumber} · ${rejectTarget.payment.stageName} (Rp ${rejectTarget.payment.amount.toLocaleString('id-ID')})`
                : null}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-xs">
            <Label>{tx('Rejection Reason (Shown to Renter)', 'Alasan Penolakan (Tampil ke Penyewa)')}</Label>
            <Textarea
              placeholder={tx(
                'e.g. Blurry transfer receipt, nominal does not match, wrong destination bank...',
                'Misal: Foto bukti buram, nominal transfer tidak sesuai, rekening tujuan salah...'
              )}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingReject}
              onClick={() => setRejectTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              variant="destructive"
              disabled={savingReject}
              onClick={() => void handleConfirmRejectInstallment()}
            >
              {savingReject
                ? tx('Rejecting...', 'Menolak...')
                : tx('Reject Proof', 'Tolak Bukti')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Incomplete Courier Confirmation Dialog (G2) */}
      <Dialog
        open={Boolean(cleanReturnConfirmTarget)}
        onOpenChange={(o) =>
          !o && busyId !== cleanReturnConfirmTarget?.id && setCleanReturnConfirmTarget(null)
        }
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {tx('Confirm Return Before Courier Finish?', 'Selesaikan Sebelum Kurir Kembali?')}
            </DialogTitle>
            <DialogDescription>
              {cleanReturnConfirmTarget
                ? tx(
                    `${cleanReturnConfirmTarget.invoiceNumber} is a delivery booking whose courier status is currently "${(cleanReturnConfirmTarget.courierStatus ?? 'pending_dispatch').replace(/_/g, ' ')}". Confirm that all gear has arrived back at the branch. Courier status will automatically sync to Returned / Completed.`,
                    `Status kurir ${cleanReturnConfirmTarget.invoiceNumber} saat ini masih "${(cleanReturnConfirmTarget.courierStatus ?? 'pending_dispatch').replace(/_/g, ' ')}". Pastikan seluruh alat sudah kembali di cabang. Status kurir akan otomatis disinkronkan ke Selesai.`
                  )
                : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={Boolean(cleanReturnConfirmTarget && busyId === cleanReturnConfirmTarget.id)}
              onClick={() => setCleanReturnConfirmTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              disabled={Boolean(cleanReturnConfirmTarget && busyId === cleanReturnConfirmTarget.id)}
              onClick={() => {
                if (cleanReturnConfirmTarget) {
                  void executeCleanReturn(cleanReturnConfirmTarget);
                }
              }}
            >
              {cleanReturnConfirmTarget && busyId === cleanReturnConfirmTarget.id
                ? tx('Completing...', 'Menyelesaikan...')
                : tx('Yes, Complete & Sync Courier', 'Ya, Selesaikan & Sinkronkan Kurir')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Superadmin Booking Status Rollback Dialog (G1) */}
      <Dialog
        open={Boolean(rollbackTarget)}
        onOpenChange={(o) => !o && !savingRollback && setRollbackTarget(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-4 w-4 text-zinc-700" strokeWidth={1.75} />
              {tx('Superadmin Status Rollback', 'Rollback Status Booking')} —{' '}
              {rollbackTarget?.invoiceNumber}
            </DialogTitle>
            <DialogDescription>
              {rollbackTarget
                ? tx(
                    `Revert "${rollbackTarget.bookingStatus}" back to a previous operational stage while synchronizing SN locks, courier checkpoints, and Cash Flow.`,
                    `Kembalikan status "${rollbackTarget.bookingStatus}" ke tahap sebelumnya sekaligus menyinkronkan kunci unit SN, kurir, dan Buku Kas.`
                  )
                : null}
            </DialogDescription>
          </DialogHeader>

          {rollbackTarget ? (() => {
            const targets = getAllowedRollbackTargets(rollbackTarget);
            const showCourierSelect =
              rollbackTarget.bookingStatus === 'completed' &&
              rollbackTarget.logisticsType === 'delivery' &&
              rollbackToStatus === 'active_rent';
            const canCleanTx =
              rollbackTarget.bookingStatus === 'completed' ||
              rollbackTarget.bookingStatus === 'cancelled' ||
              rollbackTarget.bookingStatus === 'overdue';

            const statusLabels: Record<BookingStatus, string> = {
              pending_payment: tx('Pending Payment', 'Menunggu Pembayaran'),
              waiting_verification: tx('Waiting Verification', 'Menunggu Verifikasi'),
              confirmed: tx('Confirmed (Ready for Handover)', 'Dikonfirmasi (Siap Serah Terima)'),
              active_rent: tx('Active Rent', 'Sedang Disewa'),
              overdue: tx('Overdue', 'Terlambat'),
              completed: tx('Completed', 'Selesai'),
              cancelled: tx('Cancelled', 'Dibatalkan'),
            };

            return (
              <div className="space-y-3 text-xs">
                <div className="space-y-1">
                  <Label>{tx('Rollback Target Status', 'Kembalikan ke Status')}</Label>
                  <Select
                    value={rollbackToStatus}
                    onValueChange={(v) => setRollbackToStatus(v as BookingStatus)}
                  >
                    <SelectTrigger className="h-9 bg-white text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {targets.map((st) => (
                        <SelectItem key={st} value={st}>
                          {statusLabels[st]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {showCourierSelect ? (
                  <div className="space-y-1">
                    <Label>{tx('Reopen Courier Stage To', 'Buka Kembali Status Kurir ke')}</Label>
                    <Select
                      value={rollbackCourierStatus}
                      onValueChange={(v) => setRollbackCourierStatus(v as CourierStatus)}
                    >
                      <SelectTrigger className="h-9 bg-white text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="pending_dispatch">
                          {tx('Pending Dispatch', 'Menunggu Kirim')}
                        </SelectItem>
                        <SelectItem value="out_for_delivery">
                          {tx('Out for Delivery', 'Sedang Dikirim')}
                        </SelectItem>
                        <SelectItem value="delivered">
                          {tx('Delivered to Set', 'Tiba di Lokasi')}
                        </SelectItem>
                        <SelectItem value="pickup_scheduled">
                          {tx('Pickup Scheduled', 'Jadwal Jemput')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}

                {canCleanTx ? (
                  <label className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-200 bg-zinc-50 p-2.5">
                    <input
                      type="checkbox"
                      checked={rollbackCleanupTx}
                      onChange={(e) => setRollbackCleanupTx(e.target.checked)}
                      className="mt-0.5 h-4 w-4 accent-zinc-900"
                    />
                    <span className="text-[11.5px] leading-relaxed text-zinc-700">
                      {tx(
                        'Clean up settlement refunds/fines in Cash Flow Ledger and reset damage/overdue fines.',
                        'Bersihkan transaksi refund/denda terkait di Buku Kas & reset denda kerusakan/overdue.'
                      )}
                    </span>
                  </label>
                ) : null}

                <div className="space-y-1">
                  <Label>{tx('Rollback Note (Optional)', 'Catatan Rollback (Opsional)')}</Label>
                  <Input
                    placeholder={tx(
                      'e.g. Admin accidentally clicked return early...',
                      'Misal: Admin salah klik selesai sebelum kurir menjemput...'
                    )}
                    value={rollbackReason}
                    onChange={(e) => setRollbackReason(e.target.value)}
                  />
                </div>

                <div className="rounded-md border border-zinc-200 bg-zinc-50 p-2.5 text-[11px] text-zinc-600">
                  {rollbackToStatus === 'active_rent'
                    ? tx(
                        'Physical SN units will be marked "rented" and schedule locks re-acquired.',
                        'Unit SN akan dikembalikan ke status "rented" dan jadwal dikunci ulang.'
                      )
                    : tx(
                        'Physical SN units will return to "available" with schedule lock preserved.',
                        'Unit SN kembali "available" dengan slot jadwal tetap terkunci untuk booking ini.'
                      )}
                </div>
              </div>
            );
          })() : null}

          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingRollback}
              onClick={() => setRollbackTarget(null)}
            >
              {tx('Cancel', 'Batal')}
            </Button>
            <Button
              disabled={savingRollback}
              onClick={() => void handleConfirmRollback()}
            >
              {savingRollback
                ? tx('Rolling back...', 'Memproses Rollback...')
                : tx('Confirm Rollback', 'Jalankan Rollback')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

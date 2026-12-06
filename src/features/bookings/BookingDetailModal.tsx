import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { collection, getDocs, query, where } from 'firebase/firestore';
import {
  Building2,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Clock,
  CreditCard,
  ExternalLink,
  Eye,
  FileDown,
  MapPin,
  Navigation,
  Receipt,
  ShieldAlert,
  Truck,
  User,
  X,
} from 'lucide-react';
import { db } from '@/lib/firebase';
import { calculateRentalDays } from '@/lib/availability';
import {
  getBookingPaymentSummary,
  getEffectiveBookingStatus,
  getEffectivePaymentStatus,
} from '@/lib/bookingPayments';
import { buildGoogleMapsDirectionUrl } from '@/lib/geo';
import { generateHandoverPdf } from '@/lib/handoverPdf';
import { generateInvoicePdf } from '@/lib/invoicePdf';
import { resolveBookingUnitsMap } from '@/lib/pdfUnits';
import { formatDateTime } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { calculateOverdueFine } from '@/hooks/useOverdueCalc';
import { CurrencyText } from '@/components/shared/CurrencyText';
import {
  ImagePreviewModal,
  type PreviewImageItem,
} from '@/components/shared/ImagePreviewModal';
import { LocationPickerModal } from '@/components/shared/LocationPickerModal';
import { MembershipBadge } from '@/components/shared/MembershipBadge';
import { SerialNumberTag } from '@/components/shared/SerialNumberTag';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Separator } from '@/components/ui/separator';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type {
  Booking,
  BookingPayment,
  DamageReport,
  EquipmentUnit,
  Tenant,
  UserProfile,
} from '@/types/schema';

interface BookingDetailModalProps {
  booking: Booking | null;
  tenant: Tenant | null;
  renter?: Pick<UserProfile, 'displayName' | 'email' | 'phone' | 'nik'> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  footerActions?: React.ReactNode;
  onVerifyInstallment?: (booking: Booking, payment: BookingPayment) => void;
  onRejectInstallment?: (booking: Booking, payment: BookingPayment) => void;
  busyPaymentId?: string | null;
}

export function BookingDetailModal({
  booking,
  tenant,
  renter,
  open,
  onOpenChange,
  footerActions,
  onVerifyInstallment,
  onRejectInstallment,
  busyPaymentId,
}: BookingDetailModalProps) {
  const { tx } = useI18n();
  const [previewState, setPreviewState] = useState<{
    open: boolean;
    title: string;
    images: PreviewImageItem[];
    index: number;
  }>({ open: false, title: 'Document Preview', images: [], index: 0 });
  const [mapPreviewOpen, setMapPreviewOpen] = useState(false);

  const { data: unitsById = {} } = useQuery<Record<string, EquipmentUnit>>({
    queryKey: ['booking-units', booking?.id ?? 'none'],
    enabled: Boolean(open && booking),
    staleTime: 60_000,
    queryFn: async () => (booking ? resolveBookingUnitsMap(booking) : {}),
  });

  const shouldFetchDamage = Boolean(
    open &&
      db &&
      booking &&
      (booking.damageFine > 0 ||
        Boolean(booking.damagedUnitId) ||
        booking.bookingStatus === 'completed' ||
        booking.bookingStatus === 'pending_settlement')
  );

  const { data: damageReports = [] } = useQuery<DamageReport[]>({
    queryKey: ['booking-damage-reports', booking?.id ?? 'none'],
    enabled: shouldFetchDamage,
    staleTime: 30_000,
    queryFn: async () => {
      if (!db || !booking) return [];
      const snap = await getDocs(
        query(collection(db, 'damage_reports'), where('bookingId', '==', booking.id))
      );
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as DamageReport);
    },
  });

  if (!booking) return null;

  const rentalDays = calculateRentalDays(booking.startDate.toDate(), booking.endDate.toDate());
  const handoverPhotos = booking.preRentalChecklist?.photos ?? [];
  const discountAmount = booking.discountAmount ?? 0;
  const grossSubtotal = booking.subtotal + discountAmount;
  const liveOverdue = calculateOverdueFine(
    booking,
    tenant,
    booking.returnedAt ? booking.returnedAt.toDate() : new Date()
  );
  const paymentSummary = getBookingPaymentSummary(booking);
  const effectiveBookingStatus = getEffectiveBookingStatus(booking, paymentSummary);
  const effectivePaymentStatus = getEffectivePaymentStatus(booking, paymentSummary);
  const totalFines = (booking.overdueFine || 0) + (booking.damageFine || 0);
  const paidBeyondBase = Math.max(0, paymentSummary.verifiedAmount - paymentSummary.baseTotal);
  const depositDeductedForFines =
    booking.deposit > 0 && totalFines > 0
      ? Math.min(booking.deposit, Math.max(0, totalFines - paidBeyondBase))
      : 0;
  const showDepositDeductionInstallmentRow =
    depositDeductedForFines > 0 &&
    (effectiveBookingStatus === 'completed' || effectiveBookingStatus === 'pending_settlement');
  const unbilledOverdue =
    booking.overdueFine === 0 && liveOverdue.isOverdue ? liveOverdue.estimatedFine : 0;
  const displayedTotal = booking.totalAmount + unbilledOverdue;
  const displayedRemaining = Math.max(0, displayedTotal - paymentSummary.verifiedAmount);
  const totalInstallmentRows =
    paymentSummary.payments.length + (showDepositDeductionInstallmentRow ? 1 : 0);

  const damageByUnitId: Record<string, DamageReport[]> = {};
  damageReports.forEach((rep) => {
    if (!damageByUnitId[rep.unitId]) damageByUnitId[rep.unitId] = [];
    damageByUnitId[rep.unitId].push(rep);
  });
  const damagedUnitIds = new Set<string>([
    ...Object.keys(damageByUnitId),
    ...(booking.damagedUnitId ? [booking.damagedUnitId] : []),
    ...(booking.damagedUnitIds ?? []),
  ]);

  const severityLabel = (sev: DamageReport['severity']) => {
    if (sev === 'total_loss') return tx('Total Loss', 'Hilang / Total Loss');
    if (sev === 'major') return tx('Major Damage', 'Kerusakan Mayor');
    return tx('Minor Damage', 'Kerusakan Minor');
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[88vh] max-w-3xl flex-col gap-0 overflow-hidden p-0">
          {/* Clean Editorial Header */}
          <DialogHeader className="shrink-0 border-b border-zinc-200 bg-zinc-50/80 px-6 py-4 pr-12">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="font-mono text-base font-semibold tracking-tight text-zinc-950">
                {booking.invoiceNumber}
              </DialogTitle>
              <StatusBadge status={effectiveBookingStatus} />
              {paymentSummary.hasUnresolvedRejection ? (
                <StatusBadge status="payment_rejected" />
              ) : effectivePaymentStatus === 'partial_paid' ? (
                <StatusBadge status="partial_paid" />
              ) : null}
              {booking.membershipTier ? <MembershipBadge tier={booking.membershipTier} /> : null}
              <span className="rounded border border-zinc-200 bg-white px-2 py-0.5 font-mono text-[10px] font-medium uppercase text-zinc-600">
                PAY: {paymentSummary.hasUnresolvedRejection ? 'REJECTED' : effectivePaymentStatus}
              </span>
            </div>
            <DialogDescription className="mt-1 font-mono text-[11px] text-zinc-500">
              ID: {booking.id} · {tx('Created', 'Dibuat')} {formatDateTime(booking.createdAt)}
            </DialogDescription>
          </DialogHeader>

          {/* Scrollable Body */}
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
            {/* Top 2-Column Overview */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* Left: Branch & Logistics */}
              <div className="flex flex-col justify-between space-y-3 rounded-md border border-zinc-200 bg-white p-4">
                <div className="space-y-2">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    <Building2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {tx('Branch & Logistics', 'Cabang & Logistik')}
                  </p>
                  <div>
                    <p className="text-sm font-semibold text-zinc-950">
                      {tenant?.name ?? booking.tenantId}
                    </p>
                    {tenant?.address ? (
                      <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">
                        {tenant.address}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="space-y-2 border-t border-zinc-100 pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800">
                      <Truck className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.5} />
                      {booking.logisticsType === 'delivery'
                        ? tx('Delivery & Pickup', 'Antar-Jemput')
                        : tx('Self-Pickup at Branch', 'Self-Pickup di Cabang')}
                    </span>
                    {booking.logisticsType === 'delivery' ? (
                      <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-600">
                        {(booking.courierStatus ?? 'pending_dispatch').replace(/_/g, ' ')}
                      </span>
                    ) : null}
                  </div>

                  {booking.courierName ? (
                    <p className="font-mono text-[11px] text-zinc-600">
                      {tx('Courier:', 'Kurir:')}{' '}
                      <span className="text-zinc-900">{booking.courierName}</span>
                      {booking.courierPhone ? (
                        <span className="text-zinc-500"> · {booking.courierPhone}</span>
                      ) : null}
                    </p>
                  ) : null}

                  {booking.deliveryAddress ? (
                    <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-zinc-600">
                      <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.5} />
                      <span>{booking.deliveryAddress}</span>
                    </p>
                  ) : null}

                  {booking.deliveryCoordinates ? (
                    <div className="space-y-2 rounded border border-zinc-200 bg-zinc-50 p-2.5">
                      <div className="flex items-center justify-between font-mono text-[10px] text-zinc-600">
                        <span>
                          {booking.deliveryCoordinates.lat.toFixed(5)},{' '}
                          {booking.deliveryCoordinates.lng.toFixed(5)}
                        </span>
                        {booking.deliveryDistanceKm ? (
                          <span className="font-semibold text-zinc-900">
                            {booking.deliveryDistanceKm} km
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {tenant ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 flex-1 bg-white text-[11px]"
                            onClick={() => setMapPreviewOpen(true)}
                          >
                            <Navigation className="h-3 w-3 text-primary" strokeWidth={1.5} />
                            {tx('View Map Pin', 'Lihat Pin Peta')}
                          </Button>
                        ) : null}
                        <Button
                          asChild
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 flex-1 bg-white text-[11px]"
                        >
                          <a
                            href={buildGoogleMapsDirectionUrl(
                              tenant?.coordinates,
                              booking.deliveryCoordinates
                            )}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <ExternalLink className="h-3 w-3 text-zinc-500" strokeWidth={1.5} />
                            Google Maps
                          </a>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Right: Schedule & Renter */}
              <div className="flex flex-col justify-between space-y-3 rounded-md border border-zinc-200 bg-white p-4">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      <CalendarClock className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {tx('Rental Schedule', 'Jadwal Sewa')}
                    </p>
                    <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-700">
                      {rentalDays} {tx('DAYS', 'HARI')}
                    </span>
                  </div>

                  <div className="space-y-1.5 rounded border border-zinc-100 bg-zinc-50/70 p-2.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-400">{tx('START', 'MULAI')}</span>
                      <span className="font-medium text-zinc-950">
                        {formatDateTime(booking.startDate)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-400">{tx('DUE RETURN', 'BATAS KEMBALI')}</span>
                      <span className="font-medium text-zinc-950">
                        {formatDateTime(booking.endDate)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-400">BUFFER END</span>
                      <span className="text-zinc-500">{formatDateTime(booking.bufferEndDate)}</span>
                    </div>
                    {booking.dispatchedAt ? (
                      <div className="flex items-center justify-between gap-2 border-t border-zinc-200 pt-1.5">
                        <span className="text-zinc-400">{tx('DISPATCHED', 'DISERAHKAN')}</span>
                        <span className="text-zinc-700">
                          {formatDateTime(booking.dispatchedAt)}
                        </span>
                      </div>
                    ) : null}
                    {booking.returnedAt || booking.bookingStatus === 'completed' ? (
                      <div className="-mx-2.5 -mb-2.5 mt-1.5 flex items-center justify-between gap-2 rounded-b border-t border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-emerald-800">
                        <span className="font-semibold">{tx('RETURNED', 'DIKEMBALIKAN')}</span>
                        <span className="font-semibold">
                          {booking.returnedAt
                            ? formatDateTime(booking.returnedAt)
                            : tx('Recorded Complete', 'Tercatat Selesai')}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </div>

                {renter ? (
                  <div className="space-y-1.5 border-t border-zinc-100 pt-3">
                    <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      <User className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {tx('Renter Details', 'Data Penyewa')}
                    </p>
                    <p className="font-semibold text-zinc-950">{renter.displayName}</p>
                    <div className="space-y-0.5 font-mono text-[11px] text-zinc-600">
                      <p className="truncate">{renter.email}</p>
                      {renter.phone ? (
                        <p>
                          {tx('Phone:', 'HP:')} {renter.phone}
                        </p>
                      ) : null}
                      {renter.nik ? <p>NIK: {renter.nik}</p> : null}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>

            {/* Allocated Physical Equipment Table */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {tx(
                    `Allocated Physical Units (${booking.items.length} Units)`,
                    `Unit Fisik Teralokasi (${booking.items.length} Unit)`
                  )}
                </p>
                <span className="font-mono text-[10px] text-zinc-400">
                  SERIAL-NUMBER TRACKED
                </span>
              </div>
              <div className="overflow-hidden rounded-md border border-zinc-200 bg-white">
                <table className="w-full text-xs">
                  <thead className="border-b border-zinc-200 bg-zinc-50 font-mono text-[10px] uppercase text-zinc-500">
                    <tr>
                      <th className="px-3.5 py-2 text-left">
                        {tx('Equipment & Included Accessories', 'Alat & Kelengkapan Aksesoris')}
                      </th>
                      <th className="px-3.5 py-2 text-left">Serial Number</th>
                      <th className="px-3.5 py-2 text-right">{tx('Daily Rate', 'Tarif / Hari')}</th>
                      <th className="px-3.5 py-2 text-right">
                        Subtotal ({rentalDays}
                        {tx('d', 'h')})
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100">
                    {booking.items.map((item) => {
                      const unit = unitsById[item.unitId];
                      const accessories = unit?.accessoriesIncluded ?? [];
                      const itemDamages = damageByUnitId[item.unitId] ?? [];
                      const isDamagedItem = damagedUnitIds.has(item.unitId);
                      return (
                        <tr
                          key={item.unitId}
                          className={isDamagedItem ? 'bg-red-50/40' : undefined}
                        >
                          <td className="px-3.5 py-2.5 align-top">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="font-medium text-zinc-950">{item.equipmentName}</p>
                              {isDamagedItem ? (
                                <span className="inline-flex items-center gap-1 rounded border border-red-200 bg-red-100/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-red-700">
                                  <ShieldAlert className="h-3 w-3" strokeWidth={1.75} />
                                  {itemDamages[0]
                                    ? severityLabel(itemDamages[0].severity)
                                    : tx('Damaged', 'Rusak')}
                                </span>
                              ) : null}
                            </div>
                            {accessories.length > 0 ? (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {accessories.map((acc) => (
                                  <span
                                    key={acc}
                                    className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[10px] text-zinc-600"
                                  >
                                    {acc}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                            {itemDamages.length > 0 ? (
                              <div className="mt-2 space-y-1 rounded border border-red-200/80 bg-white/90 px-2.5 py-1.5 text-[11px] text-red-900">
                                {itemDamages.map((rep) => (
                                  <div key={rep.id} className="space-y-1">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="font-medium text-red-900">
                                        {rep.description}
                                      </span>
                                      <span className="font-mono text-[10px] font-semibold text-red-700">
                                        {tx('Repair:', 'Perbaikan:')}{' '}
                                        <CurrencyText amount={rep.repairCost} />
                                      </span>
                                    </div>
                                    {rep.evidencePhotos.length > 0 ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setPreviewState({
                                            open: true,
                                            title: `${tx('Damage Evidence', 'Bukti Kerusakan')} — ${item.equipmentName} (${item.serialNumber})`,
                                            images: rep.evidencePhotos.map((u, idx) => ({
                                              url: u,
                                              label: `${item.equipmentName} · ${tx('Evidence', 'Bukti')} ${idx + 1}`,
                                            })),
                                            index: 0,
                                          })
                                        }
                                        className="inline-flex items-center gap-1 font-mono text-[10px] font-medium text-red-700 underline underline-offset-2 hover:text-red-900"
                                      >
                                        <Eye className="h-3 w-3" strokeWidth={1.5} />
                                        {tx(
                                          `View ${rep.evidencePhotos.length} Evidence Photo(s)`,
                                          `Lihat ${rep.evidencePhotos.length} Foto Bukti`
                                        )}
                                      </button>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-3.5 py-2.5 align-top">
                            <SerialNumberTag serialNumber={item.serialNumber} />
                          </td>
                          <td className="px-3.5 py-2.5 text-right align-top text-zinc-600">
                            <CurrencyText amount={item.dailyRate} />
                          </td>
                          <td className="px-3.5 py-2.5 text-right align-top font-medium text-zinc-950">
                            <CurrencyText amount={item.dailyRate * rentalDays} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Lifecycle Timestamp Audit Timeline */}
            <div className="space-y-2.5 rounded-md border border-zinc-200 bg-white p-4">
              <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                <Clock className="h-3.5 w-3.5" strokeWidth={1.5} />
                {tx('Booking Audit Timeline', 'Riwayat Timestamp Booking')}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                  <p className="font-mono text-[9px] uppercase text-zinc-400">
                    {tx('01 · Booking Created', '01 · Booking Dibuat')}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                    {formatDateTime(booking.createdAt)}
                  </p>
                </div>

                {booking.paidAt ? (
                  <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                    <p className="font-mono text-[9px] uppercase text-zinc-400">
                      {tx('02 · Payment Verified', '02 · Pembayaran Terverifikasi')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                      {formatDateTime(booking.paidAt)}
                    </p>
                  </div>
                ) : null}

                {booking.preRentalChecklist?.confirmedByUserAt ? (
                  <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                    <p className="font-mono text-[9px] uppercase text-zinc-400">
                      {tx('03 · Handover Confirmed', '03 · Handover Dikonfirmasi')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                      {formatDateTime(booking.preRentalChecklist.confirmedByUserAt)}
                    </p>
                  </div>
                ) : null}

                {booking.dispatchedAt ? (
                  <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                    <p className="font-mono text-[9px] uppercase text-zinc-400">
                      {tx('04 · Gear Dispatched', '04 · Barang Diserahkan')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                      {formatDateTime(booking.dispatchedAt)}
                    </p>
                  </div>
                ) : null}

                {booking.courierTimestamps?.delivered ? (
                  <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                    <p className="font-mono text-[9px] uppercase text-zinc-400">
                      {tx('Courier · Delivered', 'Kurir · Tiba di Lokasi')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                      {formatDateTime(booking.courierTimestamps.delivered)}
                    </p>
                  </div>
                ) : null}

                {booking.courierTimestamps?.pickup_scheduled ? (
                  <div className="rounded border border-zinc-100 bg-zinc-50 px-2.5 py-2">
                    <p className="font-mono text-[9px] uppercase text-zinc-400">
                      {tx('Courier · Return Pickup', 'Kurir · Penjemputan')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-medium text-zinc-900">
                      {formatDateTime(booking.courierTimestamps.pickup_scheduled)}
                    </p>
                  </div>
                ) : null}

                {booking.returnedAt || booking.courierTimestamps?.returned ? (
                  <div className="rounded border border-emerald-200 bg-emerald-50/70 px-2.5 py-2">
                    <p className="font-mono text-[9px] font-semibold uppercase text-emerald-700">
                      {tx('Gear Returned', 'Barang Dikembalikan')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-semibold text-emerald-950">
                      {formatDateTime(
                        booking.returnedAt ?? booking.courierTimestamps?.returned
                      )}
                    </p>
                  </div>
                ) : effectiveBookingStatus === 'completed' ||
                  effectiveBookingStatus === 'pending_settlement' ? (
                  <div className="rounded border border-emerald-200 bg-emerald-50/70 px-2.5 py-2">
                    <p className="font-mono text-[9px] font-semibold uppercase text-emerald-700">
                      {tx('Gear Returned', 'Barang Dikembalikan')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-semibold text-emerald-950">
                      {tx('Completed (legacy)', 'Selesai (data lama)')}
                    </p>
                  </div>
                ) : null}

                {booking.cancelledAt ? (
                  <div className="rounded border border-red-200 bg-red-50/70 px-2.5 py-2">
                    <p className="font-mono text-[9px] font-semibold uppercase text-red-700">
                      {tx('Booking Cancelled', 'Booking Dibatalkan')}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] font-semibold text-red-950">
                      {formatDateTime(booking.cancelledAt)}
                    </p>
                  </div>
                ) : null}
              </div>
            </div>

            {/* Bottom 2-Column: Handover & Financial Breakdown */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* Pre-Rental Handover & Bank Info */}
              <div className="space-y-3 rounded-md border border-zinc-200 bg-white p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    <ClipboardCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {tx('Pre-Rental Handover', 'Serah Terima Pra-Sewa')}
                  </span>
                  {booking.preRentalChecklist?.confirmedByUserAt ? (
                    <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                      <CheckCircle2 className="h-3 w-3" strokeWidth={1.5} />
                      {tx('Confirmed', 'Dikonfirmasi')}
                    </span>
                  ) : booking.preRentalChecklist ? (
                    <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                      {tx('Pending Confirmation', 'Menunggu Konfirmasi')}
                    </span>
                  ) : (
                    <span className="font-mono text-[10px] text-zinc-400">
                      {tx('Not Recorded Yet', 'Belum Dicatat')}
                    </span>
                  )}
                </div>

                {booking.preRentalChecklist ? (
                  <div className="space-y-2">
                    <p className="rounded border border-zinc-100 bg-zinc-50 p-2.5 text-[11px] leading-relaxed text-zinc-700">
                      {booking.preRentalChecklist.notes}
                    </p>
                    {booking.preRentalChecklist.confirmedByUserAt ? (
                      <p className="font-mono text-[10px] text-zinc-400">
                        {tx('Confirmed', 'Dikonfirmasi')}{' '}
                        {formatDateTime(booking.preRentalChecklist.confirmedByUserAt)}
                      </p>
                    ) : null}
                    {handoverPhotos.length > 0 ? (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {handoverPhotos.map((url, idx) => (
                          <button
                            key={url}
                            type="button"
                            onClick={() =>
                              setPreviewState({
                                open: true,
                                title: `${tx('Pre-Rental Handover', 'Serah Terima Pra-Sewa')} — ${booking.invoiceNumber}`,
                                images: handoverPhotos.map((u, i) => ({
                                  url: u,
                                  label: `${tx('Handover Photo', 'Foto Serah Terima')} ${i + 1}`,
                                })),
                                index: idx,
                              })
                            }
                            className="group relative h-14 w-14 overflow-hidden rounded border border-zinc-200"
                          >
                            <img
                              src={url}
                              alt={`Handover ${idx + 1}`}
                              className="h-full w-full object-cover transition-transform group-hover:scale-105"
                            />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-zinc-400">
                    {tx(
                      'Branch admin will log condition photos & checklist before equipment handover.',
                      'Admin akan mencatat foto & checklist kondisi fisik sebelum unit diserahkan.'
                    )}
                  </p>
                )}

                {!paymentSummary.isFullyPaid &&
                booking.bookingStatus !== 'cancelled' &&
                tenant?.bankDetails ? (
                  <div className="space-y-1 rounded border border-zinc-200 bg-zinc-50 p-2.5 text-[11px]">
                    <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase text-zinc-500">
                      <CreditCard className="h-3 w-3" strokeWidth={1.5} />
                      {tx('Payment Bank Account', 'Rekening Pembayaran')}
                    </p>
                    <p className="font-mono font-semibold text-zinc-900">
                      {tenant.bankDetails.bankName} · {tenant.bankDetails.accountNumber}
                    </p>
                    <p className="text-zinc-600">
                      {tx('Holder:', 'a/n')} {tenant.bankDetails.accountHolder}
                    </p>
                  </div>
                ) : null}
              </div>

              {/* Financial Breakdown (Arithmetically Transparent) */}
              <div className="flex flex-col justify-between space-y-3 rounded-md border border-zinc-200 bg-white p-4">
                <div className="space-y-2">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    <Receipt className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {tx('Payment Breakdown', 'Rincian Pembayaran')}
                  </p>

                  <div className="space-y-1.5 text-xs">
                    <div className="flex justify-between text-zinc-600">
                      <span>{tx('Rental Subtotal', 'Subtotal Sewa')}</span>
                      <CurrencyText amount={grossSubtotal} />
                    </div>
                    {discountAmount > 0 ? (
                      <div className="flex justify-between text-emerald-700">
                        <span>{tx('Member Discount', 'Diskon Member')}</span>
                        <span className="font-mono tabular-nums">
                          - <CurrencyText amount={discountAmount} />
                        </span>
                      </div>
                    ) : null}
                    <div className="flex justify-between text-zinc-600">
                      <span>{tx('Delivery Fee', 'Biaya Antar-Jemput')}</span>
                      <CurrencyText amount={booking.deliveryFee} />
                    </div>
                    <div className="flex justify-between text-zinc-600">
                      <span>{tx('Security Deposit (Liability)', 'Deposit Jaminan (Liability)')}</span>
                      <CurrencyText amount={booking.deposit} />
                    </div>
                    {booking.overdueFine > 0 ? (
                      <div className="flex items-center justify-between gap-2 text-red-700">
                        <span>{tx('Overdue Fine', 'Denda Keterlambatan')}</span>
                        <CurrencyText
                          amount={booking.overdueFine}
                          className="shrink-0 whitespace-nowrap"
                        />
                      </div>
                    ) : unbilledOverdue > 0 ? (
                      <div className="flex items-center justify-between gap-2 text-red-700">
                        <span>
                          {tx(
                            `Est. Overdue Fine (+${liveOverdue.billableLateHours}h)`,
                            `Est. Denda Telat (+${liveOverdue.billableLateHours} jam)`
                          )}
                        </span>
                        <CurrencyText
                          amount={unbilledOverdue}
                          className="shrink-0 whitespace-nowrap"
                        />
                      </div>
                    ) : null}
                    {booking.damageFine > 0 ? (
                      <div className="flex items-center justify-between gap-2 text-red-700">
                        <span>{tx('Damage Fine', 'Denda Kerusakan')}</span>
                        <CurrencyText
                          amount={booking.damageFine}
                          className="shrink-0 whitespace-nowrap"
                        />
                      </div>
                    ) : null}
                    {depositDeductedForFines > 0 ? (
                      <div className="flex items-center justify-between gap-2 text-emerald-700">
                        <span>{tx('Deducted from Deposit (Fine)', 'Potong Deposit (Denda)')}</span>
                        <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                          - <CurrencyText amount={depositDeductedForFines} />
                        </span>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <Separator />
                  <div className="flex items-center justify-between gap-2 text-sm font-semibold text-zinc-950">
                    <span>{tx('Total Payable', 'Total Tagihan')}</span>
                    <CurrencyText
                      amount={displayedTotal}
                      className="shrink-0 whitespace-nowrap"
                    />
                  </div>

                  {paymentSummary.pendingAmount > 0 ? (
                    <div className="flex items-center justify-between gap-2 text-xs text-amber-700">
                      <span>{tx('Pending Verification', 'Menunggu Verifikasi')}</span>
                      <CurrencyText
                        amount={paymentSummary.pendingAmount}
                        className="shrink-0 whitespace-nowrap font-medium"
                      />
                    </div>
                  ) : null}
                  {displayedRemaining > 0 ? (
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold text-amber-700">
                      <span>{tx('Remaining Balance', 'Sisa Tagihan')}</span>
                      <CurrencyText
                        amount={displayedRemaining}
                        className="shrink-0 whitespace-nowrap"
                      />
                    </div>
                  ) : null}

                  {totalInstallmentRows > 0 ? (
                    <div className="space-y-1.5 pt-1">
                      <p className="font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                        {tx('Payment Installments', 'Riwayat Termin Pembayaran')} (
                        {totalInstallmentRows})
                      </p>
                      <div className="divide-y divide-zinc-100 rounded border border-zinc-200 bg-white">
                        {paymentSummary.payments.map((tranche) => {
                          const isBusy = busyPaymentId === tranche.id;
                          return (
                            <div
                              key={tranche.id}
                              className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-[11px]"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-zinc-900">
                                    {tranche.stageName}
                                  </span>
                                  <span
                                    className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                                      tranche.status === 'verified'
                                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                        : tranche.status === 'rejected'
                                          ? 'border-red-200 bg-red-50 text-red-700'
                                          : 'border-amber-200 bg-amber-50 text-amber-800'
                                    }`}
                                  >
                                    {tranche.status === 'verified'
                                      ? tx('Verified', 'Terverifikasi')
                                      : tranche.status === 'rejected'
                                        ? tx('Rejected', 'Ditolak')
                                        : tx('Pending', 'Menunggu')}
                                  </span>
                                </div>
                                <p className="mt-0.5 font-mono text-[10px] text-zinc-500">
                                  <CurrencyText
                                    amount={tranche.amount}
                                    className="font-semibold text-zinc-800"
                                  />{' '}
                                  · {formatDateTime(tranche.uploadedAt)}
                                  {tranche.paymentMethod ? (
                                    <span className="ml-1.5 rounded border border-zinc-200 bg-zinc-50 px-1 py-0.5 text-[9px] uppercase text-zinc-600">
                                      {tranche.paymentMethod === 'cash'
                                        ? tx('Cash', 'Tunai')
                                        : tranche.paymentMethod === 'qris'
                                          ? 'QRIS'
                                          : tx('Transfer', 'Transfer')}
                                    </span>
                                  ) : null}
                                  {tranche.recordedByAdmin ? (
                                    <span className="ml-1 rounded border border-zinc-200 bg-zinc-100 px-1 py-0.5 text-[9px] uppercase text-zinc-700">
                                      Admin
                                    </span>
                                  ) : null}
                                </p>
                                {tranche.status === 'rejected' && tranche.notes ? (
                                  <p className="mt-0.5 text-[10.5px] font-medium text-red-700">
                                    {tx('Reason:', 'Alasan:')} {tranche.notes}
                                  </p>
                                ) : tranche.notes ? (
                                  <p className="mt-0.5 text-[10.5px] text-zinc-500">
                                    {tranche.notes}
                                  </p>
                                ) : null}
                              </div>

                              <div className="flex items-center gap-1">
                                {tranche.proofUrl ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-6 px-2 text-[10px]"
                                    onClick={() =>
                                      setPreviewState({
                                        open: true,
                                        title: `${tranche.stageName} — ${booking.invoiceNumber}`,
                                        images: [
                                          {
                                            url: tranche.proofUrl,
                                            label: `${tranche.stageName} · Rp ${tranche.amount.toLocaleString('id-ID')}`,
                                          },
                                        ],
                                        index: 0,
                                      })
                                    }
                                  >
                                    <Eye className="h-3 w-3" strokeWidth={1.5} />
                                    {tx('Proof', 'Bukti')}
                                  </Button>
                                ) : null}
                                {tranche.status === 'waiting_verification' &&
                                onVerifyInstallment ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="h-6 px-2 text-[10px]"
                                    disabled={isBusy}
                                    onClick={() => onVerifyInstallment(booking, tranche)}
                                  >
                                    <Check className="h-3 w-3" strokeWidth={1.75} />
                                    {tx('Verify', 'Verifikasi')}
                                  </Button>
                                ) : null}
                                {tranche.status === 'waiting_verification' &&
                                onRejectInstallment ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="h-6 w-6 text-red-600 hover:bg-red-50 hover:text-red-700"
                                    disabled={isBusy}
                                    title={tx('Reject installment', 'Tolak bukti termin ini')}
                                    onClick={() => onRejectInstallment(booking, tranche)}
                                  >
                                    <X className="h-3 w-3" strokeWidth={1.75} />
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                        {showDepositDeductionInstallmentRow ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 bg-zinc-50/70 px-2.5 py-2 text-[11px]">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-zinc-900">
                                  {booking.overdueFine > 0 && booking.damageFine > 0
                                    ? tx(
                                        'Deposit Deduction — Overdue & Damage Fine',
                                        'Potong Deposit — Denda Overdue & Kerusakan'
                                      )
                                    : booking.damageFine > 0
                                      ? tx(
                                          'Deposit Deduction — Damage Fine',
                                          'Potong Deposit — Denda Kerusakan'
                                        )
                                      : tx(
                                          'Deposit Deduction — Overdue Fine',
                                          'Potong Deposit — Denda Keterlambatan'
                                        )}
                                </span>
                                <span className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-zinc-700">
                                  {tx('Deposit Deducted', 'Potong Deposit')}
                                </span>
                              </div>
                              <p className="mt-0.5 font-mono text-[10px] text-zinc-500">
                                <CurrencyText
                                  amount={depositDeductedForFines}
                                  className="font-semibold text-zinc-800"
                                />
                                {booking.returnedAt
                                  ? ` · ${formatDateTime(booking.returnedAt)}`
                                  : ''}
                              </p>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : booking.paymentProofUrl ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={() =>
                        setPreviewState({
                          open: true,
                          title: `${tx('Transfer Receipt', 'Bukti Transfer')} — ${booking.invoiceNumber}`,
                          images: [
                            {
                              url: booking.paymentProofUrl!,
                              label: `Payment Proof (${booking.invoiceNumber})`,
                            },
                          ],
                          index: 0,
                        })
                      }
                    >
                      <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {tx('Preview Transfer Receipt', 'Preview Bukti Transfer')}
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          {/* Sticky Footer */}
          {(() => {
            const hasBast = [
              'confirmed',
              'active_rent',
              'overdue',
              'pending_settlement',
              'completed',
            ].includes(effectiveBookingStatus);
            return (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-zinc-200 bg-white px-6 py-3">
                {/* Left: Documents */}
                <div className="flex items-center">
                  {hasBast ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 gap-1.5 whitespace-nowrap bg-white text-xs text-zinc-700"
                        >
                          <FileDown className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.5} />
                          {tx('Documents', 'Dokumen')}
                          <ChevronDown className="h-3 w-3 text-zinc-400" strokeWidth={1.75} />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" side="top" className="w-56">
                        <DropdownMenuItem
                          className="cursor-pointer py-2"
                          onClick={() =>
                            void generateInvoicePdf({ booking, tenant, renter, unitsById })
                          }
                        >
                          <FileDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" strokeWidth={1.5} />
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-zinc-900">
                              {tx('Download Invoice', 'Unduh Invoice')}
                            </p>
                            <p className="truncate font-mono text-[10px] text-zinc-400">
                              PNG · {booking.invoiceNumber}
                            </p>
                          </div>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="cursor-pointer py-2"
                          onClick={() =>
                            void generateHandoverPdf({ booking, tenant, renter, unitsById })
                          }
                        >
                          <ClipboardCheck
                            className="h-3.5 w-3.5 shrink-0 text-zinc-500"
                            strokeWidth={1.5}
                          />
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-zinc-900">
                              {tx('Download BAST', 'Unduh BAST')}
                            </p>
                            <p className="truncate font-mono text-[10px] text-zinc-400">
                              {tx('Handover Record (PNG)', 'Berita Acara Serah Terima')}
                            </p>
                          </div>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1.5 whitespace-nowrap bg-white text-xs text-zinc-700"
                      onClick={() =>
                        void generateInvoicePdf({ booking, tenant, renter, unitsById })
                      }
                    >
                      <FileDown className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.5} />
                      {tx('Invoice PNG', 'Invoice PNG')}
                    </Button>
                  )}
                </div>

                {/* Right: Primary & Secondary Actions */}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {footerActions ?? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 whitespace-nowrap bg-white text-xs text-zinc-700"
                      onClick={() => onOpenChange(false)}
                    >
                      {tx('Close', 'Tutup')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      <ImagePreviewModal
        open={previewState.open}
        onOpenChange={(o) => setPreviewState((prev) => ({ ...prev, open: o }))}
        images={previewState.images}
        initialIndex={previewState.index}
        title={previewState.title}
      />

      {tenant && booking.deliveryCoordinates ? (
        <LocationPickerModal
          open={mapPreviewOpen}
          onOpenChange={setMapPreviewOpen}
          branchName={tenant.name}
          branchCoordinates={tenant.coordinates}
          initialCoordinates={booking.deliveryCoordinates}
          initialAddress={booking.deliveryAddress ?? ''}
          readOnly
        />
      ) : null}
    </>
  );
}

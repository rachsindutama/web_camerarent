import { useQuery } from '@tanstack/react-query';
import { getAvailableUnits } from '@/lib/availability';
import type { EquipmentUnit } from '@/types/schema';

interface UseAvailabilityParams {
  tenantId: string | null;
  equipmentIds: string[];
  startDate: Date | null;
  endDate: Date | null;
  bufferHours: number;
}

export function useAvailability({
  tenantId,
  equipmentIds,
  startDate,
  endDate,
  bufferHours,
}: UseAvailabilityParams) {
  const sortedIdsKey = [...equipmentIds].sort().join(',');
  const startMs = startDate && !Number.isNaN(startDate.getTime()) ? startDate.getTime() : null;
  const endMs = endDate && !Number.isNaN(endDate.getTime()) ? endDate.getTime() : null;

  return useQuery<Record<string, EquipmentUnit[]>>({
    queryKey: ['availability', tenantId, sortedIdsKey, startMs, endMs, bufferHours],
    enabled:
      Boolean(tenantId) &&
      equipmentIds.length > 0 &&
      startMs !== null &&
      endMs !== null &&
      endMs > startMs,
    queryFn: async () => {
      if (!tenantId || startMs === null || endMs === null) return {};
      return getAvailableUnits(
        tenantId,
        equipmentIds,
        new Date(startMs),
        new Date(endMs),
        bufferHours
      );
    },
    staleTime: 1000 * 30,
  });
}


import { describe, expect, it } from 'vitest';
import { calculateRentalDays, isOverlapping } from '@/lib/availability';

describe('availability calculations', () => {
  it('detects overlapping intervals including buffer boundary', () => {
    const existingStart = new Date('2026-12-01T10:00:00Z');
    const existingBufferEnd = new Date('2026-12-01T21:00:00Z');

    // Inside buffer (starts at 20:00 while buffer ends 21:00) -> overlaps
    expect(
      isOverlapping(
        new Date('2026-12-01T20:00:00Z'),
        new Date('2026-12-02T12:00:00Z'),
        existingStart,
        existingBufferEnd
      )
    ).toBe(true);

    // Exact boundary (starts at 21:00 when buffer ends 21:00) -> does NOT overlap
    expect(
      isOverlapping(
        new Date('2026-12-01T21:00:00Z'),
        new Date('2026-12-02T12:00:00Z'),
        existingStart,
        existingBufferEnd
      )
    ).toBe(false);

    // Ends cleanly before existing start -> does NOT overlap
    expect(
      isOverlapping(
        new Date('2026-12-01T06:00:00Z'),
        new Date('2026-12-01T10:00:00Z'),
        existingStart,
        existingBufferEnd
      )
    ).toBe(false);

    // Completely encloses existing reservation -> overlaps
    expect(
      isOverlapping(
        new Date('2026-12-01T08:00:00Z'),
        new Date('2026-12-01T23:00:00Z'),
        existingStart,
        existingBufferEnd
      )
    ).toBe(true);
  });

  it('rounds rental duration up to 24h billing cycles with 1 day minimum', () => {
    const start = new Date('2026-12-01T09:00:00Z');
    expect(calculateRentalDays(start, new Date('2026-12-01T15:00:00Z'))).toBe(1);
    expect(calculateRentalDays(start, new Date('2026-12-02T09:00:00Z'))).toBe(1);
    expect(calculateRentalDays(start, new Date('2026-12-02T10:00:00Z'))).toBe(2);
    expect(calculateRentalDays(start, new Date('2026-12-03T09:00:00Z'))).toBe(2);
  });
});


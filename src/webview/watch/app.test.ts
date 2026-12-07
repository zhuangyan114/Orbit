import { describe, expect, it } from 'vitest';
import { mapResult } from './app';

describe('WATCH rows', () => {
  it('shows the saved pointer value and keeps the storage address for writes', () => {
    const entry = mapResult({
      expression: 'watch_ptr', value: 0x20000004, display: '0x20000004 (536870916)', hex: '0x20000004',
      address: 0x2000000c, pointeeAddress: 0x20000004, hasChildren: true,
      children: [
        {
          expression: 'valid', value: 0x20000000, display: '0x20000000', hex: '0x20000000',
          address: 0x20000004, pointeeAddress: 0x20000000, hasChildren: true,
        },
        {
          expression: 'empty', value: 0, display: 'NULL', hex: '0x00000000',
          address: 0x20000008, pointeeAddress: 0, hasChildren: false,
        },
      ],
    });

    expect(entry).toMatchObject({
      value: '0x20000004', address: 0x2000000c, hasChildren: true,
      children: [
        { expression: 'watch_ptr.valid', value: '0x20000000', address: 0x20000004, hasChildren: true },
        { expression: 'watch_ptr.empty', value: 'NULL', address: 0x20000008, hasChildren: false },
      ],
    });
  });

  it('keeps showing the address of an aggregate stored inline', () => {
    const entry = mapResult({
      expression: 'watch_holder', value: 0, display: 'Holder @ 0x20000004', hex: '0x20000004',
      address: 0x20000004, hasChildren: true,
    });

    expect(entry).toMatchObject({ value: '0x20000004', hasChildren: true });
  });
});

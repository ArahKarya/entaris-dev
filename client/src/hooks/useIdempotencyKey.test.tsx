import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useIdempotencyKey } from './useIdempotencyKey';

describe('useIdempotencyKey', () => {
  it('keeps one key while the form stays open, across re-renders', () => {
    const r = renderHook(({ open }) => useIdempotencyKey(open), { initialProps: { open: true } });
    const first = r.result.current.key;
    expect(first).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
    r.rerender({ open: true });
    r.rerender({ open: true });
    expect(r.result.current.key).toBe(first);
  });

  it('takes a new key when the form opens again, not when it closes', () => {
    const r = renderHook(({ open }) => useIdempotencyKey(open), { initialProps: { open: true } });
    const first = r.result.current.key;
    r.rerender({ open: false });
    expect(r.result.current.key).toBe(first);
    r.rerender({ open: true });
    const second = r.result.current.key;
    expect(second).not.toBe(first);
    r.rerender({ open: true });
    expect(r.result.current.key).toBe(second);
  });

  it('a form mounted closed gets a fresh key on its first opening', () => {
    const r = renderHook(({ open }) => useIdempotencyKey(open), { initialProps: { open: false } });
    const closed = r.result.current.key;
    r.rerender({ open: true });
    expect(r.result.current.key).not.toBe(closed);
  });

  it('a dialog that moves to another document without closing takes a new key', () => {
    const r = renderHook(({ id }: { id: string | null }) => useIdempotencyKey(id), { initialProps: { id: 'pr-1' as string | null } });
    const first = r.result.current.key;
    r.rerender({ id: 'pr-1' });
    expect(r.result.current.key).toBe(first);
    r.rerender({ id: 'pr-2' });
    const second = r.result.current.key;
    expect(second).not.toBe(first);
    r.rerender({ id: null });
    expect(r.result.current.key).toBe(second);
  });

  it('renew() gives a new key without closing the form', () => {
    const r = renderHook(() => useIdempotencyKey());
    const first = r.result.current.key;
    act(() => r.result.current.renew());
    expect(r.result.current.key).not.toBe(first);
  });

  it('two forms never share a key', () => {
    const a = renderHook(() => useIdempotencyKey());
    const b = renderHook(() => useIdempotencyKey());
    expect(a.result.current.key).not.toBe(b.result.current.key);
  });
});

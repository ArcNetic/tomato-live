import { describe, expect, it } from 'vitest';
import { assertTransition, type TransitionSubject } from '../src/orders/stateMachine.js';
import { AppError } from '../src/errors.js';

const order = (over: Partial<TransitionSubject> = {}): TransitionSubject => ({
  status: 'PLACED',
  payment_status: 'PAID',
  customer_id: 'c1',
  restaurant_id: 'r1',
  rider_id: null,
  ...over,
});
const customer = { sub: 'c1', role: 'customer' as const };
const restaurant = { sub: 'r1', role: 'restaurant' as const };
const rider = { sub: 'd1', role: 'rider' as const };
const admin = { sub: 'a1', role: 'admin' as const };

function codeOf(fn: () => void) {
  try {
    fn();
    return 'OK';
  } catch (e) {
    return (e as AppError).code;
  }
}

describe('order state machine', () => {
  it('allows the happy path with the right actors', () => {
    expect(codeOf(() => assertTransition(order(), 'ACCEPTED', restaurant))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'ACCEPTED' }), 'READY', restaurant))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'READY', rider_id: 'd1' }), 'PICKED_UP', rider))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'PICKED_UP', rider_id: 'd1' }), 'DELIVERED', rider))).toBe('OK');
  });

  it('rejects skipping states and going backwards', () => {
    expect(codeOf(() => assertTransition(order(), 'DELIVERED', admin))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => assertTransition(order(), 'READY', restaurant))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => assertTransition(order({ status: 'READY' }), 'ACCEPTED', restaurant))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => assertTransition(order({ status: 'DELIVERED' }), 'CANCELLED', admin))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => assertTransition(order({ status: 'ACCEPTED' }), 'ACCEPTED', restaurant))).toBe('INVALID_TRANSITION');
  });

  it('enforces roles and ownership', () => {
    expect(codeOf(() => assertTransition(order(), 'ACCEPTED', customer))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(order(), 'ACCEPTED', { sub: 'other', role: 'restaurant' }))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(order({ status: 'READY', rider_id: 'd2' }), 'PICKED_UP', rider))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(order(), 'CANCELLED', { sub: 'c2', role: 'customer' }))).toBe('FORBIDDEN');
  });

  it('requires payment before acceptance', () => {
    expect(codeOf(() => assertTransition(order({ payment_status: 'PENDING' }), 'ACCEPTED', restaurant))).toBe('PAYMENT_REQUIRED');
  });

  it('applies cancellation rules', () => {
    expect(codeOf(() => assertTransition(order(), 'CANCELLED', customer))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'ACCEPTED' }), 'CANCELLED', customer))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'READY' }), 'CANCELLED', customer))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(order({ status: 'READY' }), 'CANCELLED', restaurant))).toBe('OK');
    expect(codeOf(() => assertTransition(order({ status: 'PICKED_UP' }), 'CANCELLED', admin))).toBe('INVALID_TRANSITION');
  });

  it('cannot pick up without an assigned rider', () => {
    expect(codeOf(() => assertTransition(order({ status: 'READY' }), 'PICKED_UP', admin))).toBe('NO_RIDER_ASSIGNED');
  });
});

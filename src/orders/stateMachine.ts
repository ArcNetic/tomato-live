import type { AuthUser, Role } from '../auth/auth.js';
import { AppError, conflict, forbidden } from '../errors.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * The whole state machine in one table: from -> to -> roles allowed.
 * Anything not listed is illegal.
 *
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *      \________\___________\-> CANCELLED (never after pickup)
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'], // food is cooked: the customer can no longer cancel
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

/** Which timestamp column records each status. */
export const STATUS_TIMESTAMP: Record<OrderStatus, string> = {
  PLACED: 'created_at',
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export interface TransitionSubject {
  status: OrderStatus;
  payment_status: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

/**
 * Throws an AppError if `actor` may not move `order` to `to`. Pure function,
 * so it's unit-tested without a database.
 * Checks, in order: legal transition (409), role (403), ownership (403), guards (409).
 */
export function assertTransition(order: TransitionSubject, to: OrderStatus, actor: AuthUser): void {
  const allowedFromHere = TRANSITIONS[order.status];
  const roles = allowedFromHere[to];
  if (!roles) {
    throw conflict('INVALID_TRANSITION', `Cannot move an order from ${order.status} to ${to}`, {
      from: order.status,
      to,
      allowed: Object.keys(allowedFromHere),
    });
  }
  if (!roles.includes(actor.role)) {
    throw forbidden(`Role ${actor.role} cannot move an order from ${order.status} to ${to}`);
  }
  if (actor.role === 'customer' && order.customer_id !== actor.sub) throw forbidden('Not your order');
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.sub) throw forbidden('Not your restaurant\'s order');
  if (actor.role === 'rider' && order.rider_id !== actor.sub) throw forbidden('This order is not assigned to you');

  if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted until payment succeeds');
  }
  if (to === 'PICKED_UP' && !order.rider_id) {
    throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
  }
}

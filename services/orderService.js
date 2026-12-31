const db = require('../data/db');

const TIME_ZONE = 'Asia/Dubai';
const CASH_LIMIT_FILS = 50000;
const PAYMENT_METHOD = 'Cash on delivery';
const CARD_PAYMENT_METHOD = 'Card';
const PAYMENT_METHODS = new Set([PAYMENT_METHOD, CARD_PAYMENT_METHOD]);
const SLOT_START_HOURS = [6, 8, 10, 12, 14, 16, 18, 20, 22, 24];

const dubaiDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const dubaiDateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});
const dateLabelFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric'
});

const productForOrderStatement = db.prepare(`
  SELECT
    p.id, p.vendorId, p.name, p.priceFils, p.stock,
    v.name AS vendorName, v.deliveryFeeFils, v.commissionPercent
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.id = ? AND p.active = 1 AND v.active = 1
`);
const getOrderUserStatement = db.prepare('SELECT id, email FROM users WHERE id = ?');
const insertOrderStatement = db.prepare(`
  INSERT INTO orders (
    userId, stripeSessionId, customerName, customerPhone, customerEmail, address, notes,
    deliveryDate, deliverySlot, paymentMethod, totalFils, createdAt
  ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertVendorOrderStatement = db.prepare(`
  INSERT INTO vendor_orders (
    orderId, vendorId, subtotalFils, deliveryFeeFils, commissionFils, status, paymentStatus
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const insertOrderItemStatement = db.prepare(`
  INSERT INTO order_items (vendorOrderId, productId, productName, unitPriceFils, quantity)
  VALUES (?, ?, ?, ?, ?)
`);
const updateStockStatement = db.prepare(`
  UPDATE products
  SET stock = stock - ?
  WHERE id = ? AND active = 1 AND stock >= ?
`);
const getOrderStatement = db.prepare(`
  SELECT id, customerName, deliveryDate, deliverySlot, paymentMethod, totalFils, createdAt
  FROM orders
  WHERE id = ? AND userId = ?
`);
const listUserOrdersStatement = db.prepare(`
  SELECT id, customerName, deliveryDate, deliverySlot, paymentMethod, totalFils, createdAt
  FROM orders
  WHERE userId = ?
  ORDER BY createdAt DESC, id DESC
`);
const getVendorOrdersStatement = db.prepare(`
  SELECT
    vo.id, vo.vendorId, v.name AS vendorName, vo.subtotalFils,
    vo.deliveryFeeFils, vo.commissionFils, vo.status, vo.paymentStatus, vo.needsReview
  FROM vendor_orders AS vo
  JOIN vendors AS v ON v.id = vo.vendorId
  WHERE vo.orderId = ?
  ORDER BY v.name
`);
const getOrderItemsStatement = db.prepare(`
  SELECT vendorOrderId, productId, productName, unitPriceFils, quantity
  FROM order_items
  WHERE vendorOrderId = ?
  ORDER BY id
`);
const getOrderForCancellationStatement = db.prepare(`
  SELECT id, paymentMethod, stripeSessionId
  FROM orders
  WHERE id = ? AND userId = ?
`);
const getVendorStatusesForCancellationStatement = db.prepare(`
  SELECT id, status, paymentStatus
  FROM vendor_orders
  WHERE orderId = ?
`);
const getItemsForCancellationStatement = db.prepare(`
  SELECT oi.productId, oi.quantity
  FROM vendor_orders AS vo
  JOIN order_items AS oi ON oi.vendorOrderId = vo.id
  WHERE vo.orderId = ?
`);
const cancelVendorOrdersStatement = db.prepare(`
  UPDATE vendor_orders
  SET status = 'Cancelled'
  WHERE orderId = ? AND status IN ('Confirmed', 'Awaiting payment')
`);
const restoreStockStatement = db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?');
const getStripeCheckoutOrderStatement = db.prepare(`
  SELECT id, totalFils, paymentMethod, stripeSessionId
  FROM orders
  WHERE id = ? AND userId = ? AND paymentMethod = 'Card'
`);
const attachStripeSessionStatement = db.prepare(`
  UPDATE orders
  SET stripeSessionId = ?
  WHERE id = ? AND userId = ? AND paymentMethod = 'Card' AND stripeSessionId IS NULL
`);
const getOrderForStripeSessionStatement = db.prepare(`
  SELECT id, userId, totalFils, paymentMethod, stripeSessionId
  FROM orders
  WHERE stripeSessionId = ? AND userId = ? AND paymentMethod = 'Card'
`);
const getOrderForStripeFulfillmentStatement = db.prepare(`
  SELECT id, userId, totalFils, paymentMethod, stripeSessionId
  FROM orders
  WHERE id = ? AND userId = ? AND paymentMethod = 'Card'
`);
const getVendorOrdersForPaymentStatement = db.prepare(`
  SELECT id, vendorId, status, paymentStatus, needsReview
  FROM vendor_orders
  WHERE orderId = ?
  ORDER BY id
`);
const setVendorOrderPaymentStatement = db.prepare(`
  UPDATE vendor_orders
  SET status = 'Confirmed', paymentStatus = 'Paid', needsReview = ?
  WHERE id = ? AND status = 'Awaiting payment' AND paymentStatus = 'Unpaid'
`);

const cancellableStatuses = new Set(['Confirmed', 'Awaiting payment']);

class OrderServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OrderServiceError';
    this.code = code;
  }
}

function addCalendarDays(dateString, days) {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value;
}

function getDubaiDate(now = new Date()) {
  const parts = Object.fromEntries(
    dubaiDateFormatter.formatToParts(now)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getDeliveryDateOptions(now = new Date()) {
  const today = getDubaiDate(now);
  return Array.from({ length: 8 }, (_, daysAhead) => {
    const value = addCalendarDays(today, daysAhead);
    return {
      value,
      label: dateLabelFormatter.format(new Date(`${value}T00:00:00.000Z`))
    };
  });
}

function isDeliveryDateAllowed(value, now = new Date()) {
  if (!isCalendarDate(value)) {
    return false;
  }

  const today = getDubaiDate(now);
  const latestDate = addCalendarDays(today, 7);
  return value >= today && value <= latestDate;
}

function addLocalDateTimeToEpoch(dateString, hour) {
  const normalizedDate = hour >= 24 ? addCalendarDays(dateString, 1) : dateString;
  const normalizedHour = hour % 24;
  const [year, month, day] = normalizedDate.split('-').map(Number);
  const localAsUtc = Date.UTC(year, month - 1, day, normalizedHour);
  let timestamp = localAsUtc;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const parts = Object.fromEntries(
      dubaiDateTimeFormatter.formatToParts(new Date(timestamp))
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, part.value])
    );
    const representedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    timestamp = localAsUtc - (representedAsUtc - timestamp);
  }

  return timestamp;
}

function formatSlotTime(hour) {
  const localHour = hour % 24;
  const period = localHour < 12 ? 'AM' : 'PM';
  const hour12 = localHour % 12 || 12;
  return `${hour12}:00 ${period}`;
}

function getAvailableDeliverySlots(deliveryDate, now = new Date()) {
  if (!isDeliveryDateAllowed(deliveryDate, now)) {
    return [];
  }

  const latestDate = addCalendarDays(getDubaiDate(now), 7);
  return SLOT_START_HOURS
    .map((startHour) => {
      const endHour = startHour + 2;
      const nextDay = startHour >= 24;
      const label = `${formatSlotTime(startHour)} – ${formatSlotTime(endHour)}${nextDay ? ' (next day)' : ''}`;
      return {
        value: label,
        label,
        startsAt: addLocalDateTimeToEpoch(deliveryDate, startHour),
        startsOn: nextDay ? addCalendarDays(deliveryDate, 1) : deliveryDate
      };
    })
    .filter((slot) => slot.startsAt > now.getTime() && slot.startsOn <= latestDate)
    .map(({ value, label }) => ({ value, label }));
}

function getCheckoutValues(input = {}) {
  const read = (field) => typeof input[field] === 'string' ? input[field].trim() : '';
  return {
    customerName: read('customerName'),
    customerPhone: read('customerPhone'),
    customerEmail: read('customerEmail'),
    building: read('building'),
    flat: read('flat'),
    area: read('area'),
    notes: read('notes'),
    deliveryDate: read('deliveryDate'),
    deliverySlot: read('deliverySlot'),
    paymentMethod: read('paymentMethod')
  };
}

function validateCheckoutInput(input, now = new Date(), totalFils = null) {
  const values = getCheckoutValues(input);
  const errors = {};
  const requiredFields = [
    ['customerName', 'Enter your name.'],
    ['customerPhone', 'Enter your phone number.'],
    ['customerEmail', 'Enter your email address.'],
    ['building', 'Enter your building or villa.'],
    ['flat', 'Enter your flat or unit.'],
    ['area', 'Enter your area.']
  ];

  for (const [field, message] of requiredFields) {
    if (!values[field]) {
      errors[field] = message;
    }
  }

  if (values.customerName.length > 100) {
    errors.customerName = 'Name must be 100 characters or fewer.';
  }

  const phoneDigits = values.customerPhone.replace(/\D/g, '');
  if (values.customerPhone && (
    !/^[+()\d.\-\s]+$/.test(values.customerPhone)
    || phoneDigits.length < 7
    || phoneDigits.length > 16
    || values.customerPhone.length > 32
  )) {
    errors.customerPhone = 'Enter a valid phone number.';
  }

  if (values.customerEmail && (
    values.customerEmail.length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.customerEmail)
  )) {
    errors.customerEmail = 'Enter a valid email address.';
  }

  for (const field of ['building', 'flat', 'area']) {
    if (values[field].length > 120) {
      errors[field] = 'This address field must be 120 characters or fewer.';
    }
  }

  if (values.notes.length > 1000) {
    errors.notes = 'Notes must be 1,000 characters or fewer.';
  }

  if (!PAYMENT_METHODS.has(values.paymentMethod)) {
    errors.paymentMethod = 'Choose Card or cash on delivery.';
  }

  if (!isDeliveryDateAllowed(values.deliveryDate, now)) {
    errors.deliveryDate = 'Choose a delivery date from today through the next 7 days in Dubai time.';
  } else if (!getAvailableDeliverySlots(values.deliveryDate, now).some((slot) => slot.value === values.deliverySlot)) {
    errors.deliverySlot = 'Choose a delivery slot that has not started.';
  }

  if (
    values.paymentMethod === PAYMENT_METHOD
    && totalFils !== null
    && totalFils > CASH_LIMIT_FILS
  ) {
    errors.cashLimit = `Cash on delivery is available for orders up to AED ${(CASH_LIMIT_FILS / 100).toFixed(2)}.`;
  }

  return { values, errors };
}

function createOrder(cart, input, userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new OrderServiceError('user-not-found', 'Please sign in before placing your order.');
  }
  const entries = Object.entries(cart || {});
  if (entries.length === 0) {
    throw new OrderServiceError('empty-cart', 'Your cart is empty.');
  }

  const cartItems = entries.map(([id, quantity]) => {
    const productId = Number(id);
    if (!Number.isSafeInteger(productId) || productId < 1 || !Number.isSafeInteger(quantity) || quantity < 1) {
      throw new OrderServiceError('invalid-cart', 'The cart contains an invalid item.');
    }
    return { productId, quantity };
  });

  db.exec('BEGIN IMMEDIATE');
  try {
    const user = getOrderUserStatement.get(userId);
    if (!user) {
      throw new OrderServiceError('user-not-found', 'Please sign in before placing your order.');
    }

    const values = { ...getCheckoutValues(input), customerEmail: user.email };
    const currentValidation = validateCheckoutInput(values);
    if (Object.keys(currentValidation.errors).length > 0) {
      throw new OrderServiceError('invalid-checkout', 'The selected delivery date or slot is no longer available.');
    }

    const groupsByVendor = new Map();
    for (const item of cartItems) {
      const product = productForOrderStatement.get(item.productId);
      if (!product) {
        throw new OrderServiceError('product-unavailable', 'A product in your cart is no longer available.');
      }
      if (product.stock < item.quantity) {
        throw new OrderServiceError('stock-changed', `There is not enough stock for ${product.name}.`);
      }

      if (!groupsByVendor.has(product.vendorId)) {
        groupsByVendor.set(product.vendorId, {
          vendorId: product.vendorId,
          vendorName: product.vendorName,
          deliveryFeeFils: product.deliveryFeeFils,
          commissionPercent: product.commissionPercent,
          items: [],
          subtotalFils: 0
        });
      }

      const group = groupsByVendor.get(product.vendorId);
      group.items.push({
        productId: product.id,
        productName: product.name,
        unitPriceFils: product.priceFils,
        quantity: item.quantity
      });
      group.subtotalFils += product.priceFils * item.quantity;
    }

    const groups = Array.from(groupsByVendor.values());
    const totalFils = groups.reduce(
      (total, group) => total + group.subtotalFils + group.deliveryFeeFils,
      0
    );
    if (values.paymentMethod === PAYMENT_METHOD && totalFils > CASH_LIMIT_FILS) {
      throw new OrderServiceError(
        'cash-limit',
        `Cash on delivery is available for orders up to AED ${(CASH_LIMIT_FILS / 100).toFixed(2)}.`
      );
    }

    const address = `Building: ${values.building}; Flat: ${values.flat}; Area: ${values.area}`;
    const orderId = Number(insertOrderStatement.run(
      userId,
      values.customerName,
      values.customerPhone,
      user.email,
      address,
      values.notes,
      values.deliveryDate,
      values.deliverySlot,
      values.paymentMethod,
      totalFils,
      new Date().toISOString()
    ).lastInsertRowid);

    const vendorStatus = values.paymentMethod === CARD_PAYMENT_METHOD
      ? 'Awaiting payment'
      : 'Confirmed';

    for (const group of groups) {
      const commissionFils = Math.round(group.subtotalFils * group.commissionPercent / 100);
      const vendorOrderId = Number(insertVendorOrderStatement.run(
        orderId,
        group.vendorId,
        group.subtotalFils,
        group.deliveryFeeFils,
        commissionFils,
        vendorStatus,
        'Unpaid'
      ).lastInsertRowid);

      for (const item of group.items) {
        insertOrderItemStatement.run(
          vendorOrderId,
          item.productId,
          item.productName,
          item.unitPriceFils,
          item.quantity
        );
        if (values.paymentMethod === PAYMENT_METHOD) {
          const stockUpdate = updateStockStatement.run(item.quantity, item.productId, item.quantity);
          if (stockUpdate.changes !== 1) {
            throw new OrderServiceError('stock-changed', `There is not enough stock for ${item.productName}.`);
          }
        }
      }
    }

    db.exec('COMMIT');
    return orderId;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function buildVendorOrders(orderId) {
  return getVendorOrdersStatement.all(orderId).map((vendorOrder) => ({
    ...vendorOrder,
    amountDueFils: vendorOrder.subtotalFils + vendorOrder.deliveryFeeFils,
    items: getOrderItemsStatement.all(vendorOrder.id)
  }));
}

function getOrderConfirmation(orderId, userId) {
  const order = getOrderStatement.get(orderId, userId);
  if (!order) {
    return null;
  }

  const vendorOrders = buildVendorOrders(orderId);

  return { ...order, vendorOrders };
}

function listOrdersForUser(userId) {
  return listUserOrdersStatement.all(userId).map((order) => {
    const vendorOrders = buildVendorOrders(order.id);
    return {
      ...order,
      vendorOrders,
      canCancel: vendorOrders.length > 0
        && vendorOrders.every((vendorOrder) => (
          cancellableStatuses.has(vendorOrder.status)
          && vendorOrder.paymentStatus === 'Unpaid'
        ))
    };
  });
}

function getCancellationInfo(orderId, userId) {
  const order = getOrderForCancellationStatement.get(orderId, userId);
  if (!order) {
    return null;
  }

  const vendorOrders = getVendorStatusesForCancellationStatement.all(orderId);
  return {
    ...order,
    canCancel: vendorOrders.length > 0 && vendorOrders.every((vendorOrder) => (
      cancellableStatuses.has(vendorOrder.status) && vendorOrder.paymentStatus === 'Unpaid'
    ))
  };
}

function cancelOrder(orderId, userId, stripeSessionExpired = false) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const order = getOrderForCancellationStatement.get(orderId, userId);
    if (!order) {
      throw new OrderServiceError('order-not-found', 'Order not found.');
    }

    const vendorOrders = getVendorStatusesForCancellationStatement.all(orderId);
    if (vendorOrders.length === 0 || !vendorOrders.every((vendorOrder) => (
      cancellableStatuses.has(vendorOrder.status) && vendorOrder.paymentStatus === 'Unpaid'
    ))) {
      throw new OrderServiceError('not-cancellable', 'This order can no longer be cancelled.');
    }

    if (order.paymentMethod === CARD_PAYMENT_METHOD && order.stripeSessionId && !stripeSessionExpired) {
      throw new OrderServiceError('payment-session-open', 'The card payment session must expire before cancelling this order.');
    }

    if (order.paymentMethod === PAYMENT_METHOD) {
      const items = getItemsForCancellationStatement.all(orderId);
      for (const item of items) {
        const result = restoreStockStatement.run(item.quantity, item.productId);
        if (result.changes !== 1) {
          throw new OrderServiceError('product-unavailable', 'A product could not be restocked; the order was not cancelled.');
        }
      }
    }

    const cancelled = cancelVendorOrdersStatement.run(orderId);
    if (cancelled.changes !== vendorOrders.length) {
      throw new OrderServiceError('not-cancellable', 'This order can no longer be cancelled.');
    }

    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getStripeCheckoutDetails(orderId, userId) {
  const order = getStripeCheckoutOrderStatement.get(orderId, userId);
  if (!order || order.stripeSessionId) {
    return null;
  }
  const vendorOrders = getVendorStatusesForCancellationStatement.all(orderId);
  if (!vendorOrders.length || !vendorOrders.every((vendorOrder) => (
    vendorOrder.status === 'Awaiting payment' && vendorOrder.paymentStatus === 'Unpaid'
  ))) {
    return null;
  }
  return order;
}

function attachStripeSessionId(orderId, userId, sessionId) {
  const result = attachStripeSessionStatement.run(sessionId, orderId, userId);
  if (result.changes !== 1) {
    throw new OrderServiceError('stripe-session-save-failed', 'Could not save the payment session.');
  }
}

function getOrderByStripeSessionId(sessionId, userId) {
  return getOrderForStripeSessionStatement.get(sessionId, userId) || null;
}

function fulfillCardOrder(orderId, userId, stripeSession) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const order = getOrderForStripeFulfillmentStatement.get(orderId, userId);
    if (!order || order.stripeSessionId !== stripeSession.id) {
      throw new OrderServiceError('payment-order-not-found', 'The payment does not match an order on this account.');
    }
    if (
      stripeSession.client_reference_id !== String(order.id)
      || stripeSession.metadata?.orderId !== String(order.id)
      || stripeSession.metadata?.userId !== String(userId)
      || stripeSession.payment_status !== 'paid'
      || stripeSession.mode !== 'payment'
      || stripeSession.currency !== 'aed'
      || stripeSession.amount_total !== order.totalFils
    ) {
      throw new OrderServiceError('payment-not-verified', 'Stripe could not verify this payment for the order total.');
    }

    const vendorOrders = getVendorOrdersForPaymentStatement.all(orderId);
    if (vendorOrders.length === 0) {
      throw new OrderServiceError('payment-order-invalid', 'This order has no vendor items to fulfill.');
    }

    if (vendorOrders.every((vendorOrder) => (
      vendorOrder.status === 'Confirmed' && vendorOrder.paymentStatus === 'Paid'
    ))) {
      db.exec('COMMIT');
      return { alreadyProcessed: true, needsReview: vendorOrders.some((vendorOrder) => vendorOrder.needsReview === 1) };
    }

    if (!vendorOrders.every((vendorOrder) => (
      vendorOrder.status === 'Awaiting payment' && vendorOrder.paymentStatus === 'Unpaid'
    ))) {
      throw new OrderServiceError('payment-order-state', 'This order is no longer awaiting payment.');
    }

    for (const vendorOrder of vendorOrders) {
      let needsReview = false;
      const items = getOrderItemsStatement.all(vendorOrder.id);
      for (const item of items) {
        const result = updateStockStatement.run(item.quantity, item.productId, item.quantity);
        if (result.changes !== 1) {
          needsReview = true;
        }
      }
      const update = setVendorOrderPaymentStatement.run(needsReview ? 1 : 0, vendorOrder.id);
      if (update.changes !== 1) {
        throw new OrderServiceError('payment-order-state', 'Could not confirm every vendor order.');
      }
    }

    db.exec('COMMIT');
    return {
      alreadyProcessed: false,
      needsReview: getVendorOrdersForPaymentStatement.all(orderId).some((vendorOrder) => vendorOrder.needsReview === 1)
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = {
  CASH_LIMIT_FILS,
  PAYMENT_METHOD,
  CARD_PAYMENT_METHOD,
  OrderServiceError,
  getDeliveryDateOptions,
  getAvailableDeliverySlots,
  getCheckoutValues,
  validateCheckoutInput,
  createOrder,
  getOrderConfirmation,
  listOrdersForUser,
  getCancellationInfo,
  cancelOrder,
  getStripeCheckoutDetails,
  attachStripeSessionId,
  getOrderByStripeSessionId,
  fulfillCardOrder
};

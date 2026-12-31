const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const databasePath = path.join(os.tmpdir(), `zembasko-order-test-${process.pid}.db`);
process.env.DB_PATH = databasePath;

const db = require('../data/db');
const orderService = require('../services/orderService');
const productService = require('../services/productService');
const userService = require('../services/userService');

const selectProduct = db.prepare('SELECT id, stock FROM products WHERE id = ?');
const selectOrderTotal = db.prepare('SELECT totalFils FROM orders WHERE id = ?');
const selectVendorOrder = db.prepare('SELECT status, paymentStatus, needsReview FROM vendor_orders WHERE orderId = ?');
const setProductStock = db.prepare('UPDATE products SET stock = ? WHERE id = ?');

function checkoutInput(paymentMethod) {
  const deliveryDate = orderService.getDeliveryDateOptions()[0].value;
  const deliverySlot = orderService.getAvailableDeliverySlots(deliveryDate)[0].value;
  return {
    customerName: 'Test Customer',
    customerPhone: '+971 50 123 4567',
    customerEmail: 'test@example.com',
    building: 'Test Building',
    flat: '101',
    area: 'Jumeirah',
    notes: '',
    deliveryDate,
    deliverySlot,
    paymentMethod
  };
}

function paidStripeSession(orderId, userId, totalFils, sessionId) {
  return {
    id: sessionId,
    client_reference_id: String(orderId),
    metadata: { orderId: String(orderId), userId: String(userId) },
    payment_status: 'paid',
    mode: 'payment',
    currency: 'aed',
    amount_total: totalFils
  };
}

after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    const filePath = `${databasePath}${suffix}`;
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath);
    }
  }
});

test('card fulfillment is verified and idempotent; stock review and COD cancellation work', async () => {
  assert.ok(orderService.validateCheckoutInput(
    checkoutInput(orderService.PAYMENT_METHOD),
    new Date(),
    orderService.CASH_LIMIT_FILS + 1
  ).errors.cashLimit);
  assert.equal(orderService.validateCheckoutInput(
    checkoutInput(orderService.CARD_PAYMENT_METHOD),
    new Date(),
    orderService.CASH_LIMIT_FILS + 1
  ).errors.cashLimit, undefined);

  const user = await userService.createUser('Test Customer', 'test@example.com', 'test-password-123');
  const products = productService.listProducts({});
  const cardProduct = products.find((product) => product.stock > 1);
  const anotherProduct = products.find((product) => product.id !== cardProduct.id && product.stock > 0);
  const reviewProduct = products.find((product) => (
    product.id !== cardProduct.id && product.id !== anotherProduct.id && product.stock > 1
  ));
  assert.ok(cardProduct && anotherProduct && reviewProduct);

  const cardInitialStock = selectProduct.get(cardProduct.id).stock;
  const cardOrderId = orderService.createOrder(
    { [cardProduct.id]: 1 },
    checkoutInput(orderService.CARD_PAYMENT_METHOD),
    user.id
  );
  const cardTotal = selectOrderTotal.get(cardOrderId).totalFils;
  assert.equal(selectProduct.get(cardProduct.id).stock, cardInitialStock);
  assert.deepEqual({ ...selectVendorOrder.get(cardOrderId) }, {
    status: 'Awaiting payment',
    paymentStatus: 'Unpaid',
    needsReview: 0
  });
  orderService.attachStripeSessionId(cardOrderId, user.id, 'cs_test_order_one');
  const firstSession = paidStripeSession(cardOrderId, user.id, cardTotal, 'cs_test_order_one');
  orderService.fulfillCardOrder(cardOrderId, user.id, firstSession);
  assert.equal(selectProduct.get(cardProduct.id).stock, cardInitialStock - 1);
  orderService.fulfillCardOrder(cardOrderId, user.id, firstSession);
  assert.equal(selectProduct.get(cardProduct.id).stock, cardInitialStock - 1);
  assert.throws(
    () => orderService.fulfillCardOrder(cardOrderId, user.id, { ...firstSession, amount_total: cardTotal + 1 }),
    { code: 'payment-not-verified' }
  );
  assert.equal(selectProduct.get(cardProduct.id).stock, cardInitialStock - 1);

  const reviewOrderId = orderService.createOrder(
    { [reviewProduct.id]: 1 },
    checkoutInput(orderService.CARD_PAYMENT_METHOD),
    user.id
  );
  orderService.attachStripeSessionId(reviewOrderId, user.id, 'cs_test_order_review');
  setProductStock.run(0, reviewProduct.id);
  orderService.fulfillCardOrder(
    reviewOrderId,
    user.id,
    paidStripeSession(
      reviewOrderId,
      user.id,
      selectOrderTotal.get(reviewOrderId).totalFils,
      'cs_test_order_review'
    )
  );
  assert.equal(selectProduct.get(reviewProduct.id).stock, 0);
  assert.deepEqual({ ...selectVendorOrder.get(reviewOrderId) }, {
    status: 'Confirmed',
    paymentStatus: 'Paid',
    needsReview: 1
  });

  const cancellableCardOrderId = orderService.createOrder(
    { [cardProduct.id]: 1 },
    checkoutInput(orderService.CARD_PAYMENT_METHOD),
    user.id
  );
  orderService.attachStripeSessionId(cancellableCardOrderId, user.id, 'cs_test_order_cancel');
  assert.throws(
    () => orderService.cancelOrder(cancellableCardOrderId, user.id),
    { code: 'payment-session-open' }
  );
  orderService.cancelOrder(cancellableCardOrderId, user.id, true);
  assert.equal(selectProduct.get(cardProduct.id).stock, cardInitialStock - 1);
  assert.equal(selectVendorOrder.get(cancellableCardOrderId).status, 'Cancelled');

  const codInitialStock = selectProduct.get(anotherProduct.id).stock;
  const codOrderId = orderService.createOrder(
    { [anotherProduct.id]: 1 },
    checkoutInput(orderService.PAYMENT_METHOD),
    user.id
  );
  assert.equal(selectProduct.get(anotherProduct.id).stock, codInitialStock - 1);
  orderService.cancelOrder(codOrderId, user.id);
  assert.equal(selectProduct.get(anotherProduct.id).stock, codInitialStock);
  assert.throws(
    () => orderService.cancelOrder(codOrderId, user.id),
    { code: 'not-cancellable' }
  );
});

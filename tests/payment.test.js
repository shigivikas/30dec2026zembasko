const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zembasko-payment-'));
process.env.DB_PATH = path.join(temporaryDirectory, 'payment.db');
process.env.SESSION_SECRET = 'payment-test-session-secret-1234567890abcdef';
process.env.NODE_ENV = 'test';
const fakeStripeSecretKey = 'sk_test_fake_payment_suite';
process.env.STRIPE_SECRET_KEY = fakeStripeSecretKey;
process.env.BASE_URL = 'http://127.0.0.1';

const db = require('../data/db');
const orderService = require('../services/orderService');
const productService = require('../services/productService');
const serverModule = require('../server');
const { createApp } = serverModule;

test('server exports an Express handler and app factory', () => {
  assert.equal(typeof serverModule, 'function');
  assert.equal(typeof createApp, 'function');
});

class FakeStripe {
  constructor() {
    this.sessions = new Map();
    this.createdParams = [];
    this.nextId = 1;
    this.checkout = {
      sessions: {
        create: (params) => this.createSession(params),
        retrieve: (sessionId) => this.retrieveSession(sessionId),
        expire: (sessionId) => this.expireSession(sessionId)
      }
    };
  }

  async createSession(params) {
    const sessionId = `cs_test_fake_${this.nextId++}`;
    const lineItem = params.line_items[0];
    const checkoutSession = {
      id: sessionId,
      url: `https://checkout.example.test/${sessionId}`,
      status: 'open',
      payment_status: 'unpaid',
      mode: params.mode,
      currency: lineItem.price_data.currency,
      amount_total: lineItem.price_data.unit_amount,
      client_reference_id: params.client_reference_id,
      metadata: { ...params.metadata }
    };
    this.sessions.set(sessionId, checkoutSession);
    this.createdParams.push(structuredClone(params));
    return structuredClone(checkoutSession);
  }

  async retrieveSession(sessionId) {
    const checkoutSession = this.sessions.get(sessionId);
    if (!checkoutSession) {
      throw new Error('Fake Stripe session was not found.');
    }
    return structuredClone(checkoutSession);
  }

  async expireSession(sessionId) {
    const checkoutSession = this.sessions.get(sessionId);
    if (!checkoutSession || checkoutSession.status !== 'open') {
      throw new Error('Fake Stripe session cannot be expired.');
    }
    checkoutSession.status = 'expired';
    return structuredClone(checkoutSession);
  }

  addOrphanSession(sessionId) {
    this.sessions.set(sessionId, {
      id: sessionId,
      status: 'complete',
      payment_status: 'paid',
      mode: 'payment',
      currency: 'aed',
      amount_total: 100,
      client_reference_id: 'unknown-order',
      metadata: { orderId: 'unknown-order', userId: 'unknown-user' }
    });
  }

  markPaid(sessionId) {
    const checkoutSession = this.sessions.get(sessionId);
    assert.ok(checkoutSession, 'expected a fake Checkout Session');
    checkoutSession.status = 'complete';
    checkoutSession.payment_status = 'paid';
  }
}

const fakeStripe = new FakeStripe();
const app = createApp({
  stripeClient: fakeStripe,
  configuredStripeSecretKey: fakeStripeSecretKey
});
const selectProductDetails = db.prepare(`
  SELECT p.id, p.vendorId, p.priceFils, p.stock, v.deliveryFeeFils
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.id = ?
`);
const updateProductPrice = db.prepare('UPDATE products SET priceFils = ? WHERE id = ?');
const getUserId = db.prepare('SELECT id FROM users WHERE email = ?');
const getOrdersForUser = db.prepare('SELECT id, totalFils, paymentMethod FROM orders WHERE userId = ? ORDER BY id');
const getVendorOrders = db.prepare(`
  SELECT vendorId, status, paymentStatus
  FROM vendor_orders
  WHERE orderId = ?
  ORDER BY vendorId
`);
let server;
let baseUrl;
let nextUserNumber = 1;

function createHttpClient() {
  const cookies = new Map();

  return {
    async request(route, { method = 'GET', values } = {}) {
      const headers = new Headers();
      let body;
      if (values) {
        headers.set('content-type', 'application/x-www-form-urlencoded');
        body = new URLSearchParams(values);
      }
      if (cookies.size > 0) {
        headers.set('cookie', [...cookies.values()].join('; '));
      }

      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers,
        body,
        redirect: 'manual'
      });
      for (const cookieHeader of response.headers.getSetCookie()) {
        const cookie = cookieHeader.split(';', 1)[0];
        cookies.set(cookie.split('=', 1)[0], cookie);
      }
      return response;
    }
  };
}

async function createCustomer() {
  const email = `payment-test-${nextUserNumber++}@example.test`;
  const client = createHttpClient();
  const response = await client.request('/register', {
    method: 'POST',
    values: {
      name: 'Payment Test',
      email,
      password: 'valid-payment-test-password',
      confirmPassword: 'valid-payment-test-password',
      returnTo: '/shop'
    }
  });
  assert.equal(response.status, 302);
  return { client, userId: getUserId.get(email).id };
}

function checkoutValues(paymentMethod, extraValues = {}) {
  const deliveryDate = orderService.getDeliveryDateOptions()[1].value;
  const deliverySlot = orderService.getAvailableDeliverySlots(deliveryDate)[0].value;
  return {
    customerName: 'Payment Test',
    customerPhone: '+971 50 123 4567',
    customerEmail: 'forged@example.test',
    building: 'Test Building',
    flat: '101',
    area: 'Jumeirah',
    notes: '',
    deliveryDate,
    deliverySlot,
    paymentMethod,
    ...extraValues
  };
}

function productsFromDifferentVendors() {
  const productsByVendor = new Map();
  for (const product of productService.listProducts({})) {
    if (product.stock > 0 && !productsByVendor.has(product.vendorId)) {
      productsByVendor.set(product.vendorId, product);
    }
  }
  const products = Array.from(productsByVendor.values()).slice(0, 2);
  assert.equal(products.length, 2, 'the test database should have products from two vendors');
  return products;
}

async function addProductsToCart(client, products) {
  for (const product of products) {
    const response = await client.request('/cart/items', {
      method: 'POST',
      values: { productId: String(product.id) }
    });
    assert.equal(response.status, 302);
  }
}

async function createCardOrder(products, extraValues = {}) {
  const customer = await createCustomer();
  const stockBefore = products.map((product) => selectProductDetails.get(product.id).stock);
  await addProductsToCart(customer.client, products);
  const response = await customer.client.request('/checkout', {
    method: 'POST',
    values: checkoutValues('Card', extraValues)
  });
  assert.equal(response.status, 303);

  const order = getOrdersForUser.all(customer.userId).at(-1);
  const sessionId = Array.from(fakeStripe.sessions.keys()).at(-1);
  return { ...customer, order, sessionId, products, stockBefore };
}

before(async () => {
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      process.env.BASE_URL = baseUrl;
      resolve();
    });
    server.once('error', reject);
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  db.close();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('payment routes use database amounts and enforce payment state', async (t) => {
  let twoVendorCardOrder;

  await t.test('two-vendor card cart creates one order and ignores browser prices', async () => {
    const products = productsFromDifferentVendors();
    const details = products.map((product) => selectProductDetails.get(product.id));
    const expectedTotalFils = details.reduce(
      (total, product) => total + product.priceFils + product.deliveryFeeFils,
      0
    );

    twoVendorCardOrder = await createCardOrder(products, {
      priceFils: '1',
      deliveryFeeFils: '0',
      totalFils: '1'
    });

    assert.equal(getOrdersForUser.all(twoVendorCardOrder.userId).length, 1);
    assert.equal(twoVendorCardOrder.order.totalFils, expectedTotalFils);
    assert.equal(twoVendorCardOrder.order.paymentMethod, 'Card');
    assert.equal(getVendorOrders.all(twoVendorCardOrder.order.id).length, 2);
    assert.ok(getVendorOrders.all(twoVendorCardOrder.order.id).every((vendorOrder) => (
      vendorOrder.status === 'Awaiting payment' && vendorOrder.paymentStatus === 'Unpaid'
    )));
    assert.deepEqual(
      twoVendorCardOrder.products.map((product) => selectProductDetails.get(product.id).stock),
      twoVendorCardOrder.stockBefore
    );

    const params = fakeStripe.createdParams.at(-1);
    assert.deepEqual(params.allowed_payment_method_types, ['card']);
    assert.equal(params.line_items.length, 1);
    assert.equal(params.line_items[0].price_data.currency, 'aed');
    assert.equal(params.line_items[0].price_data.unit_amount, expectedTotalFils);
  });

  await t.test('cash order over the limit is refused', async () => {
    const product = productService.listProducts({}).find((item) => item.stock > 0);
    assert.ok(product);
    const original = selectProductDetails.get(product.id);
    updateProductPrice.run(orderService.CASH_LIMIT_FILS + 1, product.id);
    try {
      const customer = await createCustomer();
      await addProductsToCart(customer.client, [product]);
      const response = await customer.client.request('/checkout', {
        method: 'POST',
        values: checkoutValues(orderService.PAYMENT_METHOD)
      });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Cash on delivery is available for orders up to AED 500\.00/);
      assert.equal(getOrdersForUser.all(customer.userId).length, 0);
      assert.equal(selectProductDetails.get(product.id).stock, original.stock);
    } finally {
      updateProductPrice.run(original.priceFils, product.id);
    }
  });

  await t.test('an unpaid session changes no stock', async () => {
    const product = productService.listProducts({}).find((item) => item.stock > 0);
    const cardOrder = await createCardOrder([product]);
    const response = await cardOrder.client.request(`/order-success?session_id=${cardOrder.sessionId}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Payment not completed/);
    assert.equal(selectProductDetails.get(product.id).stock, cardOrder.stockBefore[0]);
    assert.ok(getVendorOrders.all(cardOrder.order.id).every((vendorOrder) => (
      vendorOrder.status === 'Awaiting payment' && vendorOrder.paymentStatus === 'Unpaid'
    )));
  });

  await t.test('an unknown session id changes nothing', async () => {
    const customer = await createCustomer();
    const products = productsFromDifferentVendors();
    const stockBefore = products.map((product) => selectProductDetails.get(product.id).stock);
    const orderCountBefore = db.prepare('SELECT COUNT(*) AS count FROM orders').get().count;
    fakeStripe.addOrphanSession('cs_test_unknown_order');

    const response = await customer.client.request('/order-success?session_id=cs_test_unknown_order');
    assert.equal(response.status, 404);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count, orderCountBefore);
    assert.deepEqual(
      products.map((product) => selectProductDetails.get(product.id).stock),
      stockBefore
    );
  });

  await t.test('paid session confirms all vendor orders and success reload reduces stock once', async () => {
    const products = productsFromDifferentVendors();
    const cardOrder = await createCardOrder(products);
    fakeStripe.markPaid(cardOrder.sessionId);

    const firstResponse = await cardOrder.client.request(`/order-success?session_id=${cardOrder.sessionId}`);
    assert.equal(firstResponse.status, 302);
    assert.match(firstResponse.headers.get('location'), /\/orders\/\d+\/confirmation/);
    const stockAfterFirstLoad = products.map((product, index) => (
      selectProductDetails.get(product.id).stock === cardOrder.stockBefore[index] - 1
    ));
    assert.ok(stockAfterFirstLoad.every(Boolean));
    assert.ok(getVendorOrders.all(cardOrder.order.id).every((vendorOrder) => (
      vendorOrder.status === 'Confirmed' && vendorOrder.paymentStatus === 'Paid'
    )));

    const secondResponse = await cardOrder.client.request(`/order-success?session_id=${cardOrder.sessionId}`);
    assert.equal(secondResponse.status, 302);
    assert.deepEqual(
      products.map((product, index) => selectProductDetails.get(product.id).stock),
      cardOrder.stockBefore.map((stock) => stock - 1)
    );
  });

  await t.test('cash order is Confirmed and Unpaid, and cancellation restores stock once', async () => {
    const product = productService.listProducts({}).find((item) => item.stock > 0);
    const customer = await createCustomer();
    const stockBefore = selectProductDetails.get(product.id).stock;
    await addProductsToCart(customer.client, [product]);
    const checkoutResponse = await customer.client.request('/checkout', {
      method: 'POST',
      values: checkoutValues(orderService.PAYMENT_METHOD)
    });
    assert.equal(checkoutResponse.status, 302);

    const order = getOrdersForUser.all(customer.userId).at(-1);
    const vendorOrder = getVendorOrders.get(order.id);
    assert.equal(vendorOrder.status, 'Confirmed');
    assert.equal(vendorOrder.paymentStatus, 'Unpaid');
    assert.equal(selectProductDetails.get(product.id).stock, stockBefore - 1);

    const cancellation = await customer.client.request(`/my-orders/${order.id}/cancel`, { method: 'POST' });
    assert.equal(cancellation.status, 302);
    assert.equal(getVendorOrders.get(order.id).status, 'Cancelled');
    assert.equal(selectProductDetails.get(product.id).stock, stockBefore);

    const repeatedCancellation = await customer.client.request(`/my-orders/${order.id}/cancel`, { method: 'POST' });
    assert.equal(repeatedCancellation.status, 302);
    assert.match(repeatedCancellation.headers.get('location'), /error=not-cancellable/);
    assert.equal(selectProductDetails.get(product.id).stock, stockBefore);
  });
});

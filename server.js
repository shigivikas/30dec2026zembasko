const fs = require('node:fs');
const express = require('express');
const path = require('node:path');

const envPath = path.join(__dirname, '.env');
if (process.env.NODE_ENV !== 'test') {
  delete process.env.STRIPE_SECRET_KEY;
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

const session = require('express-session');
const Stripe = require('stripe');
const orderService = require('./services/orderService');
const productService = require('./services/productService');
const userService = require('./services/userService');
const vendorService = require('./services/vendorService');
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const configuredStripe = stripeSecretKey?.startsWith('sk_test_')
  ? new Stripe(stripeSecretKey)
  : null;

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be set to at least 32 characters.');
}

const port = process.env.PORT || 3000;

function createApp({
  stripeClient = configuredStripe,
  configuredStripeSecretKey = stripeSecretKey
} = {}) {
  const app = express();

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(express.urlencoded({ extended: false }));
  app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 7 * 24 * 60 * 60 * 1000
    }
  }));

  app.use((req, res, next) => {
    const sessionUserId = req.session.userId;
    const currentUser = Number.isSafeInteger(sessionUserId)
      ? userService.getUserById(sessionUserId)
      : null;
    if (sessionUserId && !currentUser) {
      delete req.session.userId;
    }

    req.user = currentUser;
    res.locals.currentUser = currentUser;
    const cart = req.session.cart || {};
    res.locals.cartCount = Object.values(cart).reduce((total, quantity) => total + quantity, 0);
    res.locals.formatAed = (fils) => `AED ${(fils / 100).toFixed(2)}`;
    next();
  });

  registerRoutes(app, stripeClient, configuredStripeSecretKey);
  return app;
}

function parseId(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return null;
  }

  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function getCart(sessionData) {
  if (!sessionData.cart || typeof sessionData.cart !== 'object' || Array.isArray(sessionData.cart)) {
    sessionData.cart = {};
  }

  return sessionData.cart;
}

function messageForError(code) {
  const messages = {
    'empty-checkout': 'Add an item to your cart before checking out.',
    'invalid-quantity': 'Enter a valid quantity.',
    'out-of-stock': 'That product is currently out of stock.',
    'product-unavailable': 'That product is no longer available.',
    'stock-limit': 'The requested quantity exceeds the available stock.'
  };

  return typeof code === 'string' ? messages[code] || null : null;
}

function safeReturnTo(value) {
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) {
    return value;
  }

  return '/shop';
}

function requireAuth(req, res, next) {
  if (!req.user) {
    const returnTo = safeReturnTo(req.originalUrl);
    res.redirect(`/login?returnTo=${encodeURIComponent(returnTo)}`);
    return;
  }

  next();
}

function captureCart(sessionData) {
  return Object.fromEntries(
    Object.entries(getCart(sessionData))
      .filter(([id, quantity]) => parseId(id) && Number.isSafeInteger(quantity) && quantity > 0)
  );
}

function regenerateSession(sessionData) {
  return new Promise((resolve, reject) => {
    sessionData.regenerate((error) => error ? reject(error) : resolve());
  });
}

function saveSession(sessionData) {
  return new Promise((resolve, reject) => {
    sessionData.save((error) => error ? reject(error) : resolve());
  });
}

async function startAuthenticatedSession(req, user) {
  const cart = captureCart(req.session);
  await regenerateSession(req.session);
  req.session.userId = user.id;
  req.session.cart = cart;
  await saveSession(req.session);
}

function registrationValues(body = {}) {
  return {
    name: typeof body.name === 'string' ? body.name.trim() : '',
    email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : '',
    password: typeof body.password === 'string' ? body.password : '',
    confirmPassword: typeof body.confirmPassword === 'string' ? body.confirmPassword : ''
  };
}

function validateRegistration(values) {
  const errors = {};
  if (!values.name || values.name.length > 100) {
    errors.name = 'Enter your name (100 characters or fewer).';
  }
  if (
    values.email.length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)
  ) {
    errors.email = 'Enter a valid email address.';
  }

  const passwordLength = Array.from(values.password).length;
  const passwordBytes = Buffer.byteLength(values.password, 'utf8');
  if (passwordLength < 8 || passwordBytes > 72) {
    errors.password = 'Use a password of at least 8 characters and no more than 72 UTF-8 bytes.';
  }
  if (values.confirmPassword !== values.password) {
    errors.confirmPassword = 'The passwords do not match.';
  }

  return errors;
}

function getCartSummary(sessionData, res) {
  const cart = getCart(sessionData);
  const productIds = [];

  for (const [id, quantity] of Object.entries(cart)) {
    const productId = parseId(id);
    if (!productId || !Number.isSafeInteger(quantity) || quantity < 1) {
      delete cart[id];
      continue;
    }
    productIds.push(productId);
  }

  const products = productService.listActiveProductsByIds(productIds);
  const activeProducts = new Map(products.map((product) => [String(product.id), product]));
  const groupsByVendor = new Map();

  for (const [id, quantity] of Object.entries(cart)) {
    const product = activeProducts.get(id);
    if (!product || product.stock < 1) {
      delete cart[id];
      continue;
    }

    const availableQuantity = Math.min(quantity, product.stock);
    cart[id] = availableQuantity;
    if (!groupsByVendor.has(product.vendorId)) {
      groupsByVendor.set(product.vendorId, {
        vendorId: product.vendorId,
        vendorName: product.vendorName,
        deliveryFeeFils: product.deliveryFeeFils,
        items: [],
        subtotalFils: 0
      });
    }

    const group = groupsByVendor.get(product.vendorId);
    const lineTotalFils = product.priceFils * availableQuantity;
    group.items.push({ ...product, quantity: availableQuantity, lineTotalFils });
    group.subtotalFils += lineTotalFils;
  }

  const groups = Array.from(groupsByVendor.values()).map((group) => ({
    ...group,
    totalFils: group.subtotalFils + group.deliveryFeeFils
  }));
  const grandTotalFils = groups.reduce((total, group) => total + group.totalFils, 0);
  res.locals.cartCount = Object.values(cart).reduce((total, quantity) => total + quantity, 0);

  return { groups, grandTotalFils };
}

function renderCheckout(req, res, values, fieldErrors = {}, error = null, status = 200) {
  const cartSummary = getCartSummary(req.session, res);
  const deliveryDates = orderService.getDeliveryDateOptions();
  const requestedDate = values.deliveryDate;
  const selectedDeliveryDate = deliveryDates.some((date) => date.value === requestedDate)
    ? requestedDate
    : deliveryDates[0].value;
  const deliverySlots = orderService.getAvailableDeliverySlots(selectedDeliveryDate);
  const selectedDeliverySlot = deliverySlots.some((slot) => slot.value === values.deliverySlot)
    ? values.deliverySlot
    : deliverySlots.length > 0 ? deliverySlots[0].value : '';
  const cashLimitError = values.paymentMethod === orderService.PAYMENT_METHOD
    && cartSummary.grandTotalFils > orderService.CASH_LIMIT_FILS
    ? `Cash on delivery is available for orders up to ${res.locals.formatAed(orderService.CASH_LIMIT_FILS)}.`
    : null;

  res.status(status).render('checkout', {
    title: 'Checkout',
    ...cartSummary,
    values,
    fieldErrors,
    error: error || cashLimitError,
    deliveryDates,
    deliverySlots,
    selectedDeliveryDate,
    selectedDeliverySlot,
    cashLimitFils: orderService.CASH_LIMIT_FILS,
    canPlaceOrder: !cashLimitError
  });
}

function stripeConfigurationError(stripeClient, configuredStripeSecretKey) {
  if (!configuredStripeSecretKey?.startsWith('sk_test_') || !stripeClient) {
    return 'Card payment is unavailable because a Stripe test secret (sk_test_) is not configured.';
  }

  try {
    const baseUrl = new URL(process.env.BASE_URL);
    if (!['http:', 'https:'].includes(baseUrl.protocol)) {
      throw new Error('Unsupported URL protocol');
    }
    return null;
  } catch {
    return 'Card payment is unavailable because BASE_URL must be set to a valid http or https URL.';
  }
}

function stripeBaseUrl() {
  return process.env.BASE_URL.replace(/\/+$/, '');
}

function renderPaymentResult(res, message, status = 200) {
  res.status(status).render('payment-result', {
    title: 'Payment not completed',
    message
  });
}

function registerRoutes(app, stripeClient, configuredStripeSecretKey) {
  app.get('/', (req, res) => {
    res.render('index', {
      title: 'Fresh groceries & ready meals in Jumeirah',
      cartCount: res.locals.cartCount
    });
  });

  app.get('/register', (req, res) => {
    const returnTo = safeReturnTo(req.query.returnTo);
    if (req.user) {
      res.redirect(returnTo);
      return;
    }

    res.render('register', {
      title: 'Create an account',
      values: { name: '', email: '' },
      errors: {},
      returnTo,
      error: null
    });
  });

  app.post('/register', async (req, res) => {
    const returnTo = safeReturnTo(req.body.returnTo);
    if (req.user) {
      res.redirect(returnTo);
      return;
    }

    const values = registrationValues(req.body);
    const errors = validateRegistration(values);
    if (Object.keys(errors).length > 0) {
      res.status(400).render('register', {
        title: 'Create an account',
        values,
        errors,
        returnTo,
        error: null
      });
      return;
    }

    const user = await userService.createUser(values.name, values.email, values.password);
    if (!user) {
      res.status(409).render('register', {
        title: 'Create an account',
        values,
        errors: { email: 'An account with this email already exists.' },
        returnTo,
        error: null
      });
      return;
    }

    await startAuthenticatedSession(req, user);
    res.redirect(returnTo);
  });

  app.get('/login', (req, res) => {
    const returnTo = safeReturnTo(req.query.returnTo);
    if (req.user) {
      res.redirect(returnTo);
      return;
    }

    res.render('login', {
      title: 'Log in',
      email: '',
      returnTo,
      error: null
    });
  });

  app.post('/login', async (req, res) => {
    const returnTo = safeReturnTo(req.body.returnTo);
    if (req.user) {
      res.redirect(returnTo);
      return;
    }

    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const user = await userService.authenticate(email, password);
    if (!user) {
      res.status(400).render('login', {
        title: 'Log in',
        email,
        returnTo,
        error: 'Email or password is incorrect.'
      });
      return;
    }

    await startAuthenticatedSession(req, user);
    res.redirect(returnTo);
  });

  app.post('/logout', (req, res, next) => {
    req.session.destroy((error) => {
      if (error) {
        next(error);
        return;
      }

      res.clearCookie('connect.sid', {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production'
      });
      res.redirect('/');
    });
  });

  app.get('/shop', (req, res) => {
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    const vendorId = typeof req.query.vendorId === 'string' ? parseId(req.query.vendorId) : null;

    res.render('shop/index', {
      title: 'Shop groceries and ready meals',
      products: productService.listProducts({ category, vendorId, search }),
      categories: productService.listCategories(),
      vendors: vendorService.listActiveVendors(),
      selectedCategory: category,
      selectedVendorId: vendorId ? String(vendorId) : '',
      search,
      error: messageForError(req.query.error)
    });
  });

  app.get('/vendors/:id', (req, res) => {
    const vendorId = parseId(req.params.id);
    const vendor = vendorId ? vendorService.getActiveVendorById(vendorId) : null;

    if (!vendor) {
      res.status(404).render('not-found', { title: 'Vendor not found' });
      return;
    }

    res.render('vendor', {
      title: vendor.name,
      vendor,
      products: productService.listActiveProductsByVendorId(vendor.id)
    });
  });

  app.post('/cart/items', (req, res) => {
    const productId = parseId(req.body.productId);
    const product = productId ? productService.getActiveProductById(productId) : null;

    if (!product) {
      res.redirect('/shop?error=product-unavailable');
      return;
    }

    if (product.stock < 1) {
      res.redirect('/shop?error=out-of-stock');
      return;
    }

    const cart = getCart(req.session);
    const currentQuantity = Number(cart[productId]) || 0;
    if (currentQuantity + 1 > product.stock) {
      res.redirect('/shop?error=stock-limit');
      return;
    }

    cart[productId] = currentQuantity + 1;
    res.redirect('/cart');
  });

  app.post('/cart/items/:id', (req, res) => {
    const productId = parseId(req.params.id);
    const cart = getCart(req.session);
    const product = productId ? productService.getActiveProductById(productId) : null;
    const quantity = Number(req.body.quantity);

    if (!product || !Object.hasOwn(cart, productId)) {
      res.redirect('/cart?error=product-unavailable');
      return;
    }

    if (!Number.isSafeInteger(quantity) || quantity < 0) {
      res.redirect('/cart?error=invalid-quantity');
      return;
    }

    if (quantity > product.stock) {
      res.redirect('/cart?error=stock-limit');
      return;
    }

    if (quantity === 0) {
      delete cart[productId];
    } else {
      cart[productId] = quantity;
    }

    res.redirect('/cart');
  });

  app.post('/cart/items/:id/remove', (req, res) => {
    const productId = parseId(req.params.id);
    if (productId) {
      delete getCart(req.session)[productId];
    }

    res.redirect('/cart');
  });

  app.get('/cart', (req, res) => {
    const cartSummary = getCartSummary(req.session, res);
    res.render('cart', {
      title: 'Your shopping cart',
      ...cartSummary,
      error: messageForError(req.query.error)
    });
  });

  app.get('/checkout/slots', (req, res) => {
    const deliveryDate = typeof req.query.date === 'string' ? req.query.date : '';
    const deliveryDates = orderService.getDeliveryDateOptions();
    if (!deliveryDates.some((date) => date.value === deliveryDate)) {
      res.status(400).json({ error: 'Choose a delivery date within the next 7 days.' });
      return;
    }

    res.json({ slots: orderService.getAvailableDeliverySlots(deliveryDate) });
  });

  app.get('/checkout', requireAuth, (req, res) => {
    const cartSummary = getCartSummary(req.session, res);
    if (cartSummary.groups.length === 0) {
      res.redirect('/cart?error=empty-checkout');
      return;
    }

    const requestedDate = typeof req.query.deliveryDate === 'string' ? req.query.deliveryDate : '';
    renderCheckout(
      req,
      res,
      orderService.getCheckoutValues({
        deliveryDate: requestedDate,
        customerName: req.user.name,
        customerEmail: req.user.email,
        paymentMethod: orderService.PAYMENT_METHOD
      })
    );
  });

  app.post('/checkout', requireAuth, async (req, res) => {
    const cartSummary = getCartSummary(req.session, res);
    if (cartSummary.groups.length === 0) {
      res.redirect('/cart?error=empty-checkout');
      return;
    }

    const checkoutInput = { ...req.body, customerEmail: req.user.email };
    const { values, errors } = orderService.validateCheckoutInput(
      checkoutInput,
      new Date(),
      cartSummary.grandTotalFils
    );
    const cashLimitError = errors.cashLimit || null;
    delete errors.cashLimit;

    if (Object.keys(errors).length > 0 || cashLimitError) {
      renderCheckout(req, res, values, errors, cashLimitError, 400);
      return;
    }

    if (values.paymentMethod === orderService.CARD_PAYMENT_METHOD) {
      const configError = stripeConfigurationError(stripeClient, configuredStripeSecretKey);
      if (configError) {
        renderCheckout(req, res, values, {}, configError, 503);
        return;
      }
    }

    let orderId;
    try {
      orderId = orderService.createOrder(req.session.cart, values, req.user.id);
    } catch (error) {
      if (!(error instanceof orderService.OrderServiceError)) {
        throw error;
      }

      if (error.code === 'empty-cart') {
        res.redirect('/cart?error=empty-checkout');
        return;
      }

      renderCheckout(req, res, values, {}, error.message, 409);
      return;
    }

    if (values.paymentMethod === orderService.CARD_PAYMENT_METHOD) {
      let checkoutSession = null;
      try {
        const savedOrder = orderService.getStripeCheckoutDetails(orderId, req.user.id);
        if (!savedOrder) {
          throw new Error('Saved card order could not be loaded.');
        }
        checkoutSession = await stripeClient.checkout.sessions.create({
          mode: 'payment',
          allowed_payment_method_types: ['card'],
          client_reference_id: String(orderId),
          metadata: {
            orderId: String(orderId),
            userId: String(req.user.id)
          },
          line_items: [{
            quantity: 1,
            price_data: {
              currency: 'aed',
              unit_amount: savedOrder.totalFils,
              product_data: { name: `ZEMBASKO order #${orderId}` }
            }
          }],
          success_url: `${stripeBaseUrl()}/order-success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${stripeBaseUrl()}/cart`
        });
        if (!checkoutSession.id) {
          throw new Error('Stripe returned no checkout session identifier.');
        }
        orderService.attachStripeSessionId(orderId, req.user.id, checkoutSession.id);
        if (!checkoutSession.url) {
          throw new Error('Stripe returned no checkout URL.');
        }
      } catch (error) {
        console.error('Could not create the Stripe Checkout session:', error.message);
        let cleanedUp = !checkoutSession;
        if (checkoutSession?.id) {
          try {
            let currentSession = await stripeClient.checkout.sessions.retrieve(checkoutSession.id);
            if (currentSession.payment_status === 'paid') {
              orderService.fulfillCardOrder(orderId, req.user.id, currentSession);
              req.session.cart = {};
              res.redirect(`/orders/${orderId}/confirmation`);
              return;
            }
            if (currentSession.status === 'open') {
              currentSession = await stripeClient.checkout.sessions.expire(checkoutSession.id);
            }
            cleanedUp = currentSession.status === 'expired';
          } catch (cleanupError) {
            console.error('Could not expire the unused Stripe Checkout session:', cleanupError.message);
          }
        }
        if (cleanedUp) {
          try {
            orderService.cancelOrder(orderId, req.user.id, true);
          } catch (cleanupError) {
            console.error('Could not cancel the unpayable card order:', cleanupError.message);
          }
        }
        renderCheckout(
          req,
          res,
          values,
          {},
          'We could not start card payment. Your cart is still saved; please try again or choose cash on delivery.',
          502
        );
        return;
      }

      res.redirect(303, checkoutSession.url);
      return;
    }

    req.session.cart = {};
    res.redirect(`/orders/${orderId}/confirmation`);
  });

  app.get('/my-orders', requireAuth, (req, res) => {
    const messages = {
      cancelled: 'Your order has been cancelled and the items were returned to stock.',
      'not-cancellable': 'This order can no longer be cancelled.',
      'order-not-found': 'Order not found.',
      'payment-cancel-failed': 'The card payment session could not be verified or expired, so the order was not cancelled.'
    };

    res.render('my-orders', {
      title: 'My orders',
      orders: orderService.listOrdersForUser(req.user.id),
      message: typeof req.query.success === 'string' && req.query.success === 'cancelled'
        ? messages.cancelled
        : null,
      error: typeof req.query.error === 'string' ? messages[req.query.error] || null : null
    });
  });

  app.post('/my-orders/:id/cancel', requireAuth, async (req, res) => {
    const orderId = parseId(req.params.id);
    if (!orderId) {
      res.redirect('/my-orders?error=order-not-found');
      return;
    }

    const cancellationInfo = orderService.getCancellationInfo(orderId, req.user.id);
    if (!cancellationInfo) {
      res.redirect('/my-orders?error=order-not-found');
      return;
    }
    if (!cancellationInfo.canCancel) {
      res.redirect('/my-orders?error=not-cancellable');
      return;
    }

    let stripeSessionExpired = false;
    if (cancellationInfo.paymentMethod === orderService.CARD_PAYMENT_METHOD && cancellationInfo.stripeSessionId) {
      if (!stripeClient) {
        res.redirect('/my-orders?error=payment-cancel-failed');
        return;
      }
      try {
        let stripeSession = await stripeClient.checkout.sessions.retrieve(cancellationInfo.stripeSessionId);
        if (stripeSession.payment_status === 'paid') {
          orderService.fulfillCardOrder(orderId, req.user.id, stripeSession);
          req.session.cart = {};
          res.redirect(`/orders/${orderId}/confirmation`);
          return;
        }
        if (stripeSession.status === 'open') {
          stripeSession = await stripeClient.checkout.sessions.expire(cancellationInfo.stripeSessionId);
        }
        if (stripeSession.status !== 'expired' || stripeSession.payment_status === 'paid') {
          res.redirect('/my-orders?error=payment-cancel-failed');
          return;
        }
        stripeSessionExpired = true;
      } catch (error) {
        console.error('Could not expire the Stripe session before order cancellation:', error.message);
        res.redirect('/my-orders?error=payment-cancel-failed');
        return;
      }
    }

    try {
      orderService.cancelOrder(orderId, req.user.id, stripeSessionExpired);
    } catch (error) {
      if (!(error instanceof orderService.OrderServiceError)) {
        throw error;
      }

      const errorCode = error.code === 'not-cancellable'
        ? 'not-cancellable'
        : error.code === 'order-not-found'
          ? 'order-not-found'
          : 'payment-cancel-failed';
      res.redirect(`/my-orders?error=${errorCode}`);
      return;
    }

    res.redirect('/my-orders?success=cancelled');
  });

  app.get('/order-success', requireAuth, async (req, res) => {
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id : '';
    if (!sessionId || !stripeClient) {
      renderPaymentResult(
        res,
        sessionId
          ? 'We cannot verify the payment right now. Your cart has been kept; please contact support if your card was charged.'
          : 'No payment session was provided. Your cart has been kept.',
        sessionId ? 503 : 400
      );
      return;
    }

    let stripeSession;
    try {
      stripeSession = await stripeClient.checkout.sessions.retrieve(sessionId);
    } catch (error) {
      console.error('Could not retrieve the Stripe Checkout session:', error.message);
      renderPaymentResult(
        res,
        'We could not verify the payment with Stripe. Your cart has been kept; please try again or contact support if charged.',
        502
      );
      return;
    }

    const order = orderService.getOrderByStripeSessionId(stripeSession.id, req.user.id);
    if (!order) {
      renderPaymentResult(res, 'No matching order was found for this account. Your cart has been kept.', 404);
      return;
    }
    if (stripeSession.payment_status !== 'paid') {
      renderPaymentResult(
        res,
        'Payment was not completed. Your cart is still saved, and you can try again from the shop.',
        200
      );
      return;
    }

    try {
      orderService.fulfillCardOrder(order.id, req.user.id, stripeSession);
    } catch (error) {
      if (!(error instanceof orderService.OrderServiceError)) {
        throw error;
      }
      renderPaymentResult(res, `${error.message} Your cart has been kept.`, 409);
      return;
    }

    req.session.cart = {};
    res.redirect(`/orders/${order.id}/confirmation`);
  });

  app.get('/orders/:id/confirmation', requireAuth, (req, res) => {
    const orderId = parseId(req.params.id);
    const order = orderId ? orderService.getOrderConfirmation(orderId, req.user.id) : null;
    if (!order) {
      res.status(404).render('not-found', { title: 'Order not found' });
      return;
    }
    if (
      order.paymentMethod === orderService.CARD_PAYMENT_METHOD
      && !order.vendorOrders.every((vendorOrder) => vendorOrder.paymentStatus === 'Paid')
    ) {
      res.redirect('/my-orders');
      return;
    }

    res.render('order-confirmation', {
      title: `Order #${order.id} confirmed`,
      order
    });
  });

  app.use((req, res) => {
    res.status(404).render('not-found', { title: 'Page not found' });
  });

}

const app = createApp();

if (require.main === module) {
  app.listen(port, () => {
    console.log(`ZEMBASKO is running at http://localhost:${port}`);
  });
}

module.exports = app;
module.exports.createApp = createApp;

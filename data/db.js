const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const projectRoot = path.resolve(__dirname, '..');
const databasePath = process.env.DB_PATH
  ? path.resolve(projectRoot, process.env.DB_PATH)
  : process.env.VERCEL === '1'
    ? path.join(os.tmpdir(), 'zembasko-shop.db')
    : path.join(projectRoot, 'data', 'shop.db');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });

const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS vendors (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    deliveryFeeFils INTEGER NOT NULL CHECK (typeof(deliveryFeeFils) = 'integer' AND deliveryFeeFils >= 0),
    commissionPercent REAL NOT NULL CHECK (commissionPercent >= 0 AND commissionPercent <= 100),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    vendorId INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL,
    priceFils INTEGER NOT NULL CHECK (typeof(priceFils) = 'integer' AND priceFils >= 0),
    stock INTEGER NOT NULL CHECK (typeof(stock) = 'integer' AND stock >= 0),
    imagePath TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    passwordHash TEXT NOT NULL,
    createdAt TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    userId INTEGER REFERENCES users(id),
    stripeSessionId TEXT UNIQUE,
    customerName TEXT NOT NULL,
    customerPhone TEXT NOT NULL,
    customerEmail TEXT NOT NULL,
    address TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    deliveryDate TEXT NOT NULL,
    deliverySlot TEXT NOT NULL,
    paymentMethod TEXT NOT NULL,
    totalFils INTEGER NOT NULL CHECK (typeof(totalFils) = 'integer' AND totalFils >= 0),
    createdAt TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS vendor_orders (
    id INTEGER PRIMARY KEY,
    orderId INTEGER NOT NULL REFERENCES orders(id),
    vendorId INTEGER NOT NULL REFERENCES vendors(id),
    subtotalFils INTEGER NOT NULL CHECK (typeof(subtotalFils) = 'integer' AND subtotalFils >= 0),
    deliveryFeeFils INTEGER NOT NULL CHECK (typeof(deliveryFeeFils) = 'integer' AND deliveryFeeFils >= 0),
    commissionFils INTEGER NOT NULL CHECK (typeof(commissionFils) = 'integer' AND commissionFils >= 0),
    status TEXT NOT NULL,
    paymentStatus TEXT NOT NULL,
    needsReview INTEGER NOT NULL DEFAULT 0 CHECK (needsReview IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY,
    vendorOrderId INTEGER NOT NULL REFERENCES vendor_orders(id),
    productId INTEGER NOT NULL,
    productName TEXT NOT NULL,
    unitPriceFils INTEGER NOT NULL CHECK (typeof(unitPriceFils) = 'integer' AND unitPriceFils >= 0),
    quantity INTEGER NOT NULL CHECK (typeof(quantity) = 'integer' AND quantity > 0)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS products_vendor_active ON products(vendorId, active);
  CREATE INDEX IF NOT EXISTS products_category_active ON products(category, active);
  CREATE INDEX IF NOT EXISTS vendor_orders_order ON vendor_orders(orderId);
  CREATE INDEX IF NOT EXISTS order_items_vendor_order ON order_items(vendorOrderId);
`);

const orderColumns = db.prepare('PRAGMA table_info(orders)').all();
if (!orderColumns.some((column) => column.name === 'userId')) {
  db.exec('ALTER TABLE orders ADD COLUMN userId INTEGER REFERENCES users(id)');
}
if (!orderColumns.some((column) => column.name === 'stripeSessionId')) {
  db.exec('ALTER TABLE orders ADD COLUMN stripeSessionId TEXT');
}
db.exec('CREATE INDEX IF NOT EXISTS orders_user_created ON orders(userId, createdAt DESC)');
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS orders_stripe_session_id
  ON orders(stripeSessionId)
  WHERE stripeSessionId IS NOT NULL
`);

const vendorOrderColumns = db.prepare('PRAGMA table_info(vendor_orders)').all();
if (!vendorOrderColumns.some((column) => column.name === 'needsReview')) {
  db.exec('ALTER TABLE vendor_orders ADD COLUMN needsReview INTEGER NOT NULL DEFAULT 0 CHECK (needsReview IN (0, 1))');
}

const vendorCount = db.prepare('SELECT COUNT(*) AS count FROM vendors').get().count;

if (vendorCount === 0) {
  const insertVendor = db.prepare(`
    INSERT INTO vendors (name, description, phone, deliveryFeeFils, commissionPercent, active)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const insertProduct = db.prepare(`
    INSERT INTO products (vendorId, name, category, description, unit, priceFils, stock, imagePath, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const greenFarmId = Number(insertVendor.run(
      'Green Farm',
      'Fresh-picked produce and everyday farm favourites.',
      '+971 4 000 0000',
      500,
      12
    ).lastInsertRowid);
    const cityBakeryId = Number(insertVendor.run(
      'City Bakery',
      'Small-batch bakes and pantry essentials for your table.',
      '+971 4 000 0000',
      700,
      15
    ).lastInsertRowid);
    const homeKitchenId = Number(insertVendor.run(
      'Home Kitchen',
      'Comforting, freshly prepared meals for busy days.',
      '+971 4 000 0000',
      600,
      10
    ).lastInsertRowid);

    const products = [
      [greenFarmId, 'Gala Apples', 'Fruits & Vegetables', 'Crisp, sweet apples for snacks and lunchboxes.', '1 kg', 950, 18],
      [greenFarmId, 'Vine Tomatoes', 'Fruits & Vegetables', 'Juicy tomatoes, perfect for salads and sauces.', '500 g', 650, 14],
      [greenFarmId, 'Farm Fresh Eggs', 'Dairy & Eggs', 'A carton of fresh eggs for your everyday cooking.', '6-pack', 850, 10],
      [cityBakeryId, 'Country Sourdough', 'Bakery', 'A slow-fermented loaf with a golden crust.', 'loaf', 1800, 8],
      [cityBakeryId, 'Medjool Dates', 'Pantry', 'Naturally sweet dates, a pantry and snack-time favourite.', '250 g', 1200, 12],
      [cityBakeryId, 'Fresh Orange Juice', 'Drinks', 'Bright, refreshing orange juice.', '1 L', 1450, 9],
      [homeKitchenId, 'Chicken Machboos Bowl', 'Ready Meals', 'A fragrant rice bowl inspired by a UAE classic.', 'single serving', 3200, 7],
      [homeKitchenId, 'Garden Veg Pasta', 'Ready Meals', 'Pasta tossed with seasonal vegetables and herbs.', 'single serving', 2600, 0]
    ];

    for (const [vendorId, name, category, description, unit, priceFils, stock] of products) {
      insertProduct.run(
        vendorId,
        name,
        category,
        description,
        unit,
        priceFils,
        stock,
        '/images/product-placeholder.svg'
      );
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = db;

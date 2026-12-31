const db = require('../data/db');

const listProductsStatement = db.prepare(`
  SELECT
    p.id, p.vendorId, p.name, p.category, p.description, p.unit,
    p.priceFils, p.stock, p.imagePath,
    v.name AS vendorName, v.deliveryFeeFils
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.active = 1
    AND v.active = 1
    AND (? = '' OR p.category = ?)
    AND (? IS NULL OR p.vendorId = ?)
    AND (? = '' OR p.name LIKE ? OR p.description LIKE ? OR v.name LIKE ?)
  ORDER BY p.name
`);

const listCategoriesStatement = db.prepare(`
  SELECT DISTINCT p.category
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.active = 1 AND v.active = 1
  ORDER BY p.category
`);

const getActiveProductStatement = db.prepare(`
  SELECT
    p.id, p.vendorId, p.name, p.category, p.description, p.unit,
    p.priceFils, p.stock, p.imagePath,
    v.name AS vendorName, v.deliveryFeeFils
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.id = ? AND p.active = 1 AND v.active = 1
`);

const getProductsByVendorStatement = db.prepare(`
  SELECT
    p.id, p.vendorId, p.name, p.category, p.description, p.unit,
    p.priceFils, p.stock, p.imagePath,
    v.name AS vendorName, v.deliveryFeeFils
  FROM products AS p
  JOIN vendors AS v ON v.id = p.vendorId
  WHERE p.vendorId = ? AND p.active = 1 AND v.active = 1
  ORDER BY p.name
`);

function listProducts({ category = '', vendorId = null, search = '' } = {}) {
  const categoryFilter = category.trim();
  const searchFilter = search.trim();
  const wildcardSearch = `%${searchFilter}%`;

  return listProductsStatement.all(
    categoryFilter,
    categoryFilter,
    vendorId,
    vendorId,
    searchFilter,
    wildcardSearch,
    wildcardSearch,
    wildcardSearch
  );
}

function listCategories() {
  return listCategoriesStatement.all().map((row) => row.category);
}

function getActiveProductById(id) {
  return getActiveProductStatement.get(id);
}

function listActiveProductsByVendorId(vendorId) {
  return getProductsByVendorStatement.all(vendorId);
}

function listActiveProductsByIds(ids) {
  if (ids.length === 0) {
    return [];
  }

  const placeholders = ids.map(() => '?').join(', ');
  const statement = db.prepare(`
    SELECT
      p.id, p.vendorId, p.name, p.category, p.description, p.unit,
      p.priceFils, p.stock, p.imagePath,
      v.name AS vendorName, v.deliveryFeeFils
    FROM products AS p
    JOIN vendors AS v ON v.id = p.vendorId
    WHERE p.id IN (${placeholders}) AND p.active = 1 AND v.active = 1
    ORDER BY v.name, p.name
  `);

  return statement.all(...ids);
}

module.exports = {
  listProducts,
  listCategories,
  getActiveProductById,
  listActiveProductsByVendorId,
  listActiveProductsByIds
};

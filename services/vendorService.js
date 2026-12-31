const db = require('../data/db');

const listActiveVendorsStatement = db.prepare(`
  SELECT id, name, description, phone, deliveryFeeFils, commissionPercent
  FROM vendors
  WHERE active = 1
  ORDER BY name
`);

const getActiveVendorStatement = db.prepare(`
  SELECT id, name, description, phone, deliveryFeeFils, commissionPercent
  FROM vendors
  WHERE id = ? AND active = 1
`);

function listActiveVendors() {
  return listActiveVendorsStatement.all();
}

function getActiveVendorById(id) {
  return getActiveVendorStatement.get(id);
}

module.exports = { listActiveVendors, getActiveVendorById };

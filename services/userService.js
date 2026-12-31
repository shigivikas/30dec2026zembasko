const bcrypt = require('bcryptjs');
const db = require('../data/db');

const HASH_ROUNDS = 12;
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('invalid-zembasko-login-password', HASH_ROUNDS);

const insertUserStatement = db.prepare(`
  INSERT INTO users (name, email, passwordHash, createdAt)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(email) DO NOTHING
`);
const getUserByEmailStatement = db.prepare(`
  SELECT id, name, email, passwordHash
  FROM users
  WHERE email = ?
`);
const getUserByIdStatement = db.prepare(`
  SELECT id, name, email
  FROM users
  WHERE id = ?
`);

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

function publicUser(user) {
  if (!user) {
    return null;
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email
  };
}

async function createUser(name, email, password) {
  const normalizedEmail = normalizeEmail(email);
  const passwordHash = await bcrypt.hash(password, HASH_ROUNDS);
  const result = insertUserStatement.run(
    name.trim(),
    normalizedEmail,
    passwordHash,
    new Date().toISOString()
  );

  if (result.changes !== 1) {
    return null;
  }

  return publicUser(getUserByIdStatement.get(Number(result.lastInsertRowid)));
}

async function authenticate(email, password) {
  const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  const user = getUserByEmailStatement.get(normalizedEmail);
  const passwordValue = typeof password === 'string' ? password : '';
  const passwordLengthValid = Buffer.byteLength(passwordValue, 'utf8') <= 72;
  const passwordMatches = await bcrypt.compare(
    passwordLengthValid ? passwordValue : '',
    user ? user.passwordHash : DUMMY_PASSWORD_HASH
  );

  return user && passwordLengthValid && passwordMatches ? publicUser(user) : null;
}

function getUserById(id) {
  return publicUser(getUserByIdStatement.get(id));
}

module.exports = { createUser, authenticate, getUserById };

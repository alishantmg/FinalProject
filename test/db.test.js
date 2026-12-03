const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'driveeasy-db-test-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.CRMS_DB_PATH = dbPath;

const db = require('../db');

test('initializes schema and seeds default users and vehicles', async () => {
  await db.readyPromise;

  const users = db.prepare('SELECT id, email, role FROM users ORDER BY id').all();
  const vehicles = db.prepare('SELECT plate, status FROM vehicles ORDER BY id').all();

  assert.equal(users.length, 3);
  assert.deepEqual(users.map((user) => user.email), [
    'admin@driveeasy.com',
    'agent@driveeasy.com',
    'jane@example.com'
  ]);
  assert.equal(users[0].role, 'admin');
  assert.equal(vehicles.length, 6);
  assert.ok(vehicles.every((vehicle) => vehicle.status === 'Available'));
});

test('run inserts rows and returns the inserted id; get and all return rows', async () => {
  await db.readyPromise;
  const insert = db.prepare(`
    INSERT INTO users (first_name, last_name, email, password_hash, role)
    VALUES (?, ?, ?, ?, ?)
  `);
  const result = insert.run('Test', 'Person', 'test.person@example.com', 'hash', 'customer');

  assert.ok(result.lastInsertRowid > 0);
  assert.deepEqual(db.prepare('SELECT first_name, last_name, email FROM users WHERE id = ?').get(result.lastInsertRowid), {
    first_name: 'Test',
    last_name: 'Person',
    email: 'test.person@example.com'
  });
  assert.equal(db.prepare('SELECT id FROM users WHERE role = ?').all('customer').length, 2);
});

test('undefined parameters bind as SQL NULL', async () => {
  await db.readyPromise;
  const row = db.prepare('SELECT ? AS value').get(undefined);
  assert.equal(row.value, null);
});

test('users table rejects duplicate email addresses', async () => {
  await db.readyPromise;
  const insertUser = db.prepare(`
    INSERT INTO users (first_name, last_name, email, password_hash, role)
    VALUES (?, ?, ?, ?, ?)
  `);

  assert.throws(
    () => insertUser.run('Duplicate', 'User', 'jane@example.com', 'hash', 'customer'),
    /UNIQUE constraint failed: users\.email/i
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users WHERE email = ?').get('jane@example.com').count, 1);
});

test('get returns null and all returns an empty list when there are no matches', async () => {
  await db.readyPromise;

  assert.equal(db.prepare('SELECT id FROM users WHERE email = ?').get('missing@example.com'), null);
  assert.deepEqual(db.prepare('SELECT id FROM users WHERE email LIKE ?').all('missing-%@example.com'), []);
});

test('vehicle columns use their configured defaults', async () => {
  await db.readyPromise;
  const result = db.prepare(`
    INSERT INTO vehicles (make, model, year, plate, category, daily_rate)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('Test', 'Defaults', 2025, 'TEST-DEFAULTS', 'Economy', 40);

  assert.deepEqual(db.prepare('SELECT transmission, seats, status FROM vehicles WHERE id = ?').get(result.lastInsertRowid), {
    transmission: 'Automatic',
    seats: 5,
    status: 'Available'
  });
});

test('vehicles table rejects duplicate license plates', async () => {
  await db.readyPromise;
  const insertVehicle = db.prepare(`
    INSERT INTO vehicles (make, model, year, plate, category, daily_rate)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  assert.throws(
    () => insertVehicle.run('Duplicate', 'Vehicle', 2025, 'BC-CR23', 'Economy', 40),
    /UNIQUE constraint failed: vehicles\.plate/i
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM vehicles WHERE plate = ?').get('BC-CR23').count, 1);
});

test('exec changes are persisted and reloaded from disk', async () => {
  await db.readyPromise;
  db.exec("UPDATE vehicles SET status = 'Maintenance' WHERE plate = 'BC-CR23'");
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE plate = ?').get('BC-CR23').status, 'Maintenance');

  delete require.cache[require.resolve('../db')];
  const reloadedDb = require('../db');
  await reloadedDb.readyPromise;
  assert.equal(reloadedDb.prepare('SELECT status FROM vehicles WHERE plate = ?').get('BC-CR23').status, 'Maintenance');
});

test.after(() => {
  delete process.env.CRMS_DB_PATH;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

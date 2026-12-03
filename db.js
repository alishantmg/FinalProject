const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const initSqlJs = require('sql.js');

const dbPath = process.env.CRMS_DB_PATH || path.join(__dirname, 'crms.db');

let SQL;
let rawDb;

function saveDb() {
  if (!rawDb) return;
  const data = rawDb.export();
  fs.writeFileSync(dbPath, Buffer.from(data));
}

function normalizeParams(params) {
  return params.map((p) => (p === undefined ? null : p));
}

function prepare(sql) {
  return {
    run(...params) {
      const stmt = rawDb.prepare(sql);
      stmt.bind(normalizeParams(params));
      while (stmt.step()) {}
      stmt.free();
      const res = rawDb.exec('SELECT last_insert_rowid() AS id');
      const lastInsertRowid = (res[0] && res[0].values[0]) ? res[0].values[0][0] : 0;
      saveDb();
      return { lastInsertRowid };
    },
    get(...params) {
      const stmt = rawDb.prepare(sql);
      stmt.bind(normalizeParams(params));
      let row = null;
      if (stmt.step()) {
        row = stmt.getAsObject();
      }
      stmt.free();
      return row;
    },
    all(...params) {
      const stmt = rawDb.prepare(sql);
      stmt.bind(normalizeParams(params));
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      stmt.free();
      return rows;
    }
  };
}

function exec(sql) {
  rawDb.exec(sql);
  saveDb();
}

const readyPromise = (async () => {
  SQL = await initSqlJs();
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    rawDb = new SQL.Database(fileBuffer);
  } else {
    rawDb = new SQL.Database();
  }

  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      dob TEXT,
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      license_no TEXT,
      license_expiry TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer',
      reset_token TEXT,
      reset_expires INTEGER
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      year INTEGER NOT NULL,
      plate TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL,
      transmission TEXT NOT NULL DEFAULT 'Automatic',
      seats INTEGER NOT NULL DEFAULT 5,
      daily_rate REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'Available',
      maintenance_reason TEXT DEFAULT '',
      photo_url TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref_code TEXT UNIQUE NOT NULL,
      invoice_no TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      vehicle_id INTEGER NOT NULL,
      pickup_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      pickup_location TEXT NOT NULL DEFAULT 'Kamloops Downtown Branch',
      addons TEXT DEFAULT '[]',
      addons_total REAL DEFAULT 0,
      subtotal REAL NOT NULL,
      tax_amount REAL NOT NULL,
      total_price REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'Confirmed',
      payment_status TEXT NOT NULL DEFAULT 'Unpaid',
      refund_flagged INTEGER DEFAULT 0,
      paid_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id)
    );

    CREATE TABLE IF NOT EXISTS operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER UNIQUE NOT NULL,
      checkout_odometer INTEGER,
      checkout_fuel TEXT,
      checked_out_at TEXT,
      return_time TEXT,
      return_odometer INTEGER,
      return_fuel TEXT,
      late_fee REAL DEFAULT 0,
      damage_desc TEXT DEFAULT '',
      damage_photo_name TEXT DEFAULT '',
      damage_cost REAL DEFAULT 0,
      FOREIGN KEY (booking_id) REFERENCES bookings(id)
    );
  `);

  const userCount = prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  if (userCount === 0) {
    const insertUser = prepare(`
      INSERT INTO users (first_name, last_name, dob, email, phone, license_no, license_expiry, password_hash, role)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertUser.run('Admin', 'User', '1990-01-01', 'admin@driveeasy.com', '2505550100', 'ADM-001', '2030-12-31', bcrypt.hashSync('Admin123!', 10), 'admin');
    insertUser.run('Alex', 'Agent', '1995-05-15', 'agent@driveeasy.com', '2505550101', 'AGT-002', '2029-10-01', bcrypt.hashSync('Agent123!', 10), 'agent');
    insertUser.run('Jane', 'Smith', '1998-08-20', 'jane@example.com', '2505550199', 'S1234-56789', '2029-06-30', bcrypt.hashSync('Customer123!', 10), 'customer');
  }

  const vehicleCount = prepare('SELECT COUNT(*) AS cnt FROM vehicles').get().cnt;
  if (vehicleCount === 0) {
    const insertVehicle = prepare(`
      INSERT INTO vehicles (make, model, year, plate, category, transmission, seats, daily_rate, status, maintenance_reason, photo_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertVehicle.run('Toyota', 'Corolla', 2023, 'BC-CR23', 'Economy', 'Automatic', 5, 55, 'Available', '', 'https://images.unsplash.com/photo-1623869675781-80aa31012a5a?auto=format&fit=crop&w=600&q=60');
    insertVehicle.run('Honda', 'Civic', 2022, 'BC-CV22', 'Economy', 'Manual', 5, 52, 'Available', '', 'https://images.unsplash.com/photo-1606664515524-ed2f786a0bd6?auto=format&fit=crop&w=600&q=60');
    insertVehicle.run('Hyundai', 'Elantra', 2024, 'BC-EL24', 'Economy', 'Automatic', 5, 58, 'Available', '', 'https://images.unsplash.com/photo-1590362891991-f776e747a588?auto=format&fit=crop&w=600&q=60');
    insertVehicle.run('Nissan', 'Rogue', 2023, 'BC-RG23', 'SUV', 'Automatic', 5, 79, 'Available', '', 'https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?auto=format&fit=crop&w=600&q=60');
    insertVehicle.run('Ford', 'Escape', 2022, 'BC-ES22', 'SUV', 'Automatic', 5, 75, 'Available', '', 'https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?auto=format&fit=crop&w=600&q=60');
    insertVehicle.run('Mercedes', 'Sprinter', 2023, 'BC-SP23', 'Van', 'Automatic', 12, 115, 'Available', '', 'https://images.unsplash.com/photo-1527786356703-4b1000e73a9c?auto=format&fit=crop&w=600&q=60');
  }

  saveDb();
})();

module.exports = { prepare, exec, readyPromise };

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: 'driveeasy-crms-secret-key',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    maxAge: 30 * 60 * 1000, // 30 minutes idle timeout (CRMS-10)
    httpOnly: true
  }
}));

const ADDON_PRICES = {
  'Child Seat': 10,
  'GPS': 8,
  'Extra Driver': 15
};
const TAX_RATE = 0.12;

function attachUser(req, res, next) {
  res.locals.currentUser = req.session.user || null;
  res.locals.flash = req.session.flash || null;
  req.session.flash = null;
  next();
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function requireAuth(req, res, next) {
  if (!req.session.user) {
    setFlash(req, 'warning', 'Please log in to continue.');
    return res.redirect('/login');
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) {
      setFlash(req, 'warning', 'Please log in first.');
      return res.redirect('/login');
    }
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).render('error', {
        title: 'Access Denied',
        message: 'Access denied: you do not have permission to view this page.'
      });
    }
    next();
  };
}

function calcDays(pickup, ret) {
  const d1 = new Date(pickup + 'T00:00:00');
  const d2 = new Date(ret + 'T00:00:00');
  const diff = Math.round((d2 - d1) / (1000 * 60 * 60 * 24));
  return diff > 0 ? diff : 0;
}

function calculatePricing(dailyRate, days, selectedAddons) {
  const list = Array.isArray(selectedAddons) ? selectedAddons : (selectedAddons ? [selectedAddons] : []);
  const validAddons = list.filter(a => Object.prototype.hasOwnProperty.call(ADDON_PRICES, a));
  const addonsPerDay = validAddons.reduce((sum, item) => sum + ADDON_PRICES[item], 0);
  const addonsTotal = Number((addonsPerDay * days).toFixed(2));
  const subtotal = Number(((dailyRate * days) + addonsTotal).toFixed(2));
  const taxAmount = Number((subtotal * TAX_RATE).toFixed(2));
  const totalPrice = Number((subtotal + taxAmount).toFixed(2));
  return { validAddons, addonsTotal, subtotal, taxAmount, totalPrice };
}

function isVehicleAvailable(vehicleId, pickupDate, returnDate, excludeBookingId = null) {
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!v || v.status !== 'Available') return false;
  let sql = `
    SELECT COUNT(*) AS cnt FROM bookings
    WHERE vehicle_id = ?
      AND status IN ('Confirmed', 'In Progress')
      AND NOT (return_date <= ? OR pickup_date >= ?)
  `;
  const params = [vehicleId, pickupDate, returnDate];
  if (excludeBookingId) {
    sql += ' AND id != ?';
    params.push(excludeBookingId);
  }
  const overlap = db.prepare(sql).get(...params).cnt;
  return overlap === 0;
}

function sendMockEmail(toEmail, subject, body) {
  console.log(`\n[MOCK EMAIL SENT] To: ${toEmail} | Subject: ${subject}\n${body}\n`);
}

app.use(attachUser);

// Home & Search (CRMS-17)
app.get('/', (req, res) => {
  const { pickup_date = '', return_date = '', category = '', transmission = '', sort = 'price_asc', location = 'Kamloops Downtown Branch' } = req.query;
  let errors = {};
  let vehicles = [];

  const today = new Date().toISOString().split('T')[0];

  if (pickup_date || return_date) {
    if (!pickup_date) errors.pickup_date = 'Pick-up date is required.';
    if (!return_date) errors.return_date = 'Return date is required.';
    if (pickup_date && pickup_date < today) errors.pickup_date = 'Pick-up date cannot be in the past.';
    if (pickup_date && return_date && return_date <= pickup_date) {
      errors.return_date = 'Return date must be after the pick-up date.';
    }

    if (Object.keys(errors).length === 0) {
      let sql = `
        SELECT * FROM vehicles
        WHERE status = 'Available'
          AND id NOT IN (
            SELECT vehicle_id FROM bookings
            WHERE status IN ('Confirmed', 'In Progress')
              AND NOT (return_date <= ? OR pickup_date >= ?)
          )
      `;
      const params = [pickup_date, return_date];
      if (category && category !== 'All') {
        sql += ' AND category = ?';
        params.push(category);
      }
      if (transmission && transmission !== 'Any') {
        sql += ' AND transmission = ?';
        params.push(transmission);
      }
      if (sort === 'price_desc') sql += ' ORDER BY daily_rate DESC';
      else sql += ' ORDER BY daily_rate ASC';

      const days = calcDays(pickup_date, return_date);
      vehicles = db.prepare(sql).all(...params).map(v => {
        const pricing = calculatePricing(v.daily_rate, days, []);
        return { ...v, days, estimatedTotal: pricing.totalPrice, baseRental: (v.daily_rate * days).toFixed(2) };
      });
    }
  }

  res.render('home', {
    query: { pickup_date, return_date, category, transmission, sort, location },
    errors,
    vehicles,
    searched: Boolean(pickup_date || return_date) && Object.keys(errors).length === 0
  });
});

// Vehicle Catalogue (CRMS-14)
app.get('/vehicles', (req, res) => {
  const { category = 'All', transmission = 'Any', sort = 'price_asc', pickup_date = '', return_date = '' } = req.query;
  let sql = `SELECT * FROM vehicles WHERE status != 'Retired'`;
  const params = [];
  if (category && category !== 'All') {
    sql += ' AND category = ?';
    params.push(category);
  }
  if (transmission && transmission !== 'Any') {
    sql += ' AND transmission = ?';
    params.push(transmission);
  }
  if (sort === 'price_desc') sql += ' ORDER BY daily_rate DESC';
  else sql += ' ORDER BY daily_rate ASC';

  const days = (pickup_date && return_date && calcDays(pickup_date, return_date) > 0) ? calcDays(pickup_date, return_date) : 1;
  const vehicles = db.prepare(sql).all(...params).map(v => ({
    ...v,
    days,
    estimatedTotal: calculatePricing(v.daily_rate, days, []).totalPrice
  }));

  res.render('vehicles', { vehicles, query: { category, transmission, sort, pickup_date, return_date } });
});

// Vehicle Details & Price Calculator (CRMS-18, CRMS-21)
app.get('/vehicles/:id', (req, res) => {
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(req.params.id);
  if (!vehicle || vehicle.status === 'Retired') {
    return res.status(404).render('error', { title: 'Not Found', message: 'Vehicle not found.' });
  }
  const today = new Date().toISOString().split('T')[0];
  const tomorrow = new Date(Date.now() + 86400000 * 3).toISOString().split('T')[0];
  const pickup_date = req.query.pickup_date || today;
  const return_date = req.query.return_date || tomorrow;
  const location = req.query.location || 'Kamloops Downtown Branch';
  const days = Math.max(1, calcDays(pickup_date, return_date));
  const pricing = calculatePricing(vehicle.daily_rate, days, []);

  res.render('vehicle_detail', {
    vehicle,
    pickup_date,
    return_date,
    location,
    days,
    pricing,
    addonPrices: ADDON_PRICES,
    taxRate: TAX_RATE,
    errorMsg: null
  });
});

// Prepare Booking & Redirect to Payment (CRMS-18, CRMS-21)
app.post('/bookings/prepare', requireAuth, (req, res) => {
  const { vehicle_id, pickup_date, return_date, location } = req.body;
  const addons = req.body.addons || [];
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle_id);
  if (!vehicle) return res.redirect('/vehicles');

  const days = calcDays(pickup_date, return_date);
  if (days <= 0) {
    const pricing = calculatePricing(vehicle.daily_rate, 1, addons);
    return res.render('vehicle_detail', {
      vehicle, pickup_date, return_date, location: location || 'Kamloops Downtown Branch',
      days: 1, pricing, addonPrices: ADDON_PRICES, taxRate: TAX_RATE,
      errorMsg: 'Return date must be after pick-up date.'
    });
  }

  if (!isVehicleAvailable(vehicle.id, pickup_date, return_date)) {
    const pricing = calculatePricing(vehicle.daily_rate, days, addons);
    return res.render('vehicle_detail', {
      vehicle, pickup_date, return_date, location: location || 'Kamloops Downtown Branch',
      days, pricing, addonPrices: ADDON_PRICES, taxRate: TAX_RATE,
      errorMsg: 'Sorry, this vehicle was just booked for these dates. Please pick other dates or another vehicle.'
    });
  }

  const pricing = calculatePricing(vehicle.daily_rate, days, addons);
  req.session.pendingBooking = {
    vehicle_id: vehicle.id,
    pickup_date,
    return_date,
    location: location || 'Kamloops Downtown Branch',
    days,
    addons: pricing.validAddons,
    addons_total: pricing.addonsTotal,
    subtotal: pricing.subtotal,
    tax_amount: pricing.taxAmount,
    total_price: pricing.totalPrice
  };

  res.redirect('/payment');
});

// Payment Screen (CRMS-22)
app.get('/payment', requireAuth, (req, res) => {
  const pending = req.session.pendingBooking;
  if (!pending) return res.redirect('/vehicles');
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(pending.vehicle_id);
  res.render('payment', { pending, vehicle, errors: {}, paymentError: null });
});

app.post('/payment', requireAuth, (req, res) => {
  const pending = req.session.pendingBooking;
  if (!pending) return res.redirect('/vehicles');
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(pending.vehicle_id);
  const { card_name, card_number, expiry, cvv } = req.body;

  const cleanCard = (card_number || '').replace(/\s+/g, '');
  const errors = {};
  if (!card_name || !card_name.trim()) errors.card_name = 'Name on card is required.';
  if (!/^\d{12,19}$/.test(cleanCard)) errors.card_number = 'Card number is not valid.';
  if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test((expiry || '').trim())) errors.expiry = 'Use MM/YY format.';
  if (!/^\d{3,4}$/.test((cvv || '').trim())) errors.cvv = 'CVV is required.';

  if (Object.keys(errors).length > 0) {
    return res.render('payment', { pending, vehicle, errors, paymentError: null });
  }

  // Simulate sandbox gateway failure if card ends with 0000
  if (cleanCard.endsWith('0000')) {
    return res.render('payment', {
      pending,
      vehicle,
      errors: {},
      paymentError: 'Payment failed. Please check your card details or try another card.'
    });
  }

  // Re-verify availability right before saving (no double-booking)
  if (!isVehicleAvailable(pending.vehicle_id, pending.pickup_date, pending.return_date)) {
    return res.render('payment', {
      pending,
      vehicle,
      errors: {},
      paymentError: 'This vehicle was just booked by someone else for these dates.'
    });
  }

  const refCode = 'BK-' + Math.floor(1000 + Math.random() * 9000) + '-' + Date.now().toString().slice(-3);
  const seqCount = db.prepare('SELECT COUNT(*) AS cnt FROM bookings').get().cnt + 1;
  const invoiceNo = 'INV-' + String(1000 + seqCount);
  const nowIso = new Date().toISOString();

  const insertBooking = db.prepare(`
    INSERT INTO bookings (
      ref_code, invoice_no, user_id, vehicle_id, pickup_date, return_date, pickup_location,
      addons, addons_total, subtotal, tax_amount, total_price, status, payment_status, paid_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Confirmed', 'Paid', ?, ?)
  `);

  const info = insertBooking.run(
    refCode,
    invoiceNo,
    req.session.user.id,
    pending.vehicle_id,
    pending.pickup_date,
    pending.return_date,
    pending.location,
    JSON.stringify(pending.addons),
    pending.addons_total,
    pending.subtotal,
    pending.tax_amount,
    pending.total_price,
    nowIso,
    nowIso
  );

  // Never store card details in DB
  delete req.session.pendingBooking;

  sendMockEmail(
    req.session.user.email,
    `Booking Confirmation - ${refCode}`,
    `Ref: ${refCode} | Vehicle: ${vehicle.make} ${vehicle.model} (${vehicle.year}) | Dates: ${pending.pickup_date} to ${pending.return_date} | Location: ${pending.location} | Total Paid: $${pending.total_price.toFixed(2)}`
  );

  res.redirect(`/bookings/confirmation/${info.lastInsertRowid}`);
});

// Booking Confirmation (CRMS-20)
app.get('/bookings/confirmation/:id', requireAuth, (req, res) => {
  const booking = db.prepare(`
    SELECT b.*, v.make, v.model, v.year, v.category, u.first_name, u.last_name, u.email
    FROM bookings b
    JOIN vehicles v ON b.vehicle_id = v.id
    JOIN users u ON b.user_id = u.id
    WHERE b.id = ?
  `).get(req.params.id);

  if (!booking || (booking.user_id !== req.session.user.id && req.session.user.role === 'customer')) {
    return res.status(403).render('error', { title: 'Forbidden', message: 'Booking not accessible.' });
  }

  res.render('confirmation', { booking });
});

// My Bookings, Modify & Cancel (CRMS-19, CRMS-20, CRMS-28)
app.get('/bookings', requireAuth, (req, res) => {
  const tab = req.query.tab === 'previous' ? 'previous' : 'current';
  const rows = db.prepare(`
    SELECT b.*, v.make, v.model, v.year, v.category
    FROM bookings b
    JOIN vehicles v ON b.vehicle_id = v.id
    WHERE b.user_id = ?
    ORDER BY b.created_at DESC
  `).all(req.session.user.id);

  const now = Date.now();
  const enriched = rows.map(b => {
    const pickupMs = new Date(b.pickup_date + 'T09:00:00').getTime();
    const hoursUntilPickup = (pickupMs - now) / (1000 * 60 * 60);
    const canCancel = b.status === 'Confirmed' && hoursUntilPickup > 24;
    const isPast = b.status === 'Completed' || b.status === 'Cancelled' || new Date(b.return_date + 'T23:59:59').getTime() < now;
    return { ...b, canCancel, isPast, addonsList: JSON.parse(b.addons || '[]') };
  });

  const filtered = tab === 'previous' ? enriched.filter(b => b.isPast) : enriched.filter(b => !b.isPast);
  res.render('bookings', { bookings: filtered, tab, allCount: enriched.length });
});

app.post('/bookings/:id/modify', requireAuth, (req, res) => {
  const { pickup_date, return_date } = req.body;
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ? AND user_id = ?').get(req.params.id, req.session.user.id);
  if (!booking) return res.redirect('/bookings');

  const days = calcDays(pickup_date, return_date);
  if (days <= 0) {
    setFlash(req, 'danger', 'Return date must be after pick-up date.');
    return res.redirect('/bookings');
  }

  if (!isVehicleAvailable(booking.vehicle_id, pickup_date, return_date, booking.id)) {
    setFlash(req, 'danger', 'Vehicle is not available for those new dates.');
    return res.redirect('/bookings');
  }

  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(booking.vehicle_id);
  const pricing = calculatePricing(vehicle.daily_rate, days, JSON.parse(booking.addons || '[]'));

  db.prepare(`
    UPDATE bookings
    SET pickup_date = ?, return_date = ?, addons_total = ?, subtotal = ?, tax_amount = ?, total_price = ?
    WHERE id = ?
  `).run(pickup_date, return_date, pricing.addonsTotal, pricing.subtotal, pricing.taxAmount, pricing.totalPrice, booking.id);

  sendMockEmail(req.session.user.email, `Booking Modified - ${booking.ref_code}`, `Updated dates: ${pickup_date} to ${return_date}.`);
  setFlash(req, 'success', `Booking ${booking.ref_code} dates updated. Confirmation email sent.`);
  res.redirect('/bookings');
});

app.post('/bookings/:id/cancel', requireAuth, (req, res) => {
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
  if (!booking || (booking.user_id !== req.session.user.id && !['admin', 'agent'].includes(req.session.user.role))) {
    return res.redirect('/bookings');
  }

  const pickupMs = new Date(booking.pickup_date + 'T09:00:00').getTime();
  const hoursUntilPickup = (pickupMs - Date.now()) / (1000 * 60 * 60);
  const refundFlag = hoursUntilPickup > 24 ? 1 : 0;

  db.prepare(`UPDATE bookings SET status = 'Cancelled', refund_flagged = ? WHERE id = ?`).run(refundFlag, booking.id);

  const owner = db.prepare('SELECT email FROM users WHERE id = ?').get(booking.user_id);
  if (owner) {
    sendMockEmail(owner.email, `Booking Cancelled - ${booking.ref_code}`, `Cancelled. Refund flagged (>24h): ${refundFlag ? 'Yes' : 'No'}.`);
  }

  setFlash(req, 'info', `Booking ${booking.ref_code} cancelled.${refundFlag ? ' Flagged for full refund (>24h notice).' : ''}`);
  res.redirect(req.session.user.role === 'admin' ? '/admin' : '/bookings');
});

// Printable Invoice (CRMS-23)
app.get('/invoice/:id', requireAuth, (req, res) => {
  const booking = db.prepare(`
    SELECT b.*, v.make, v.model, v.year, v.plate, v.category, v.daily_rate,
           u.first_name, u.last_name, u.email, u.phone
    FROM bookings b
    JOIN vehicles v ON b.vehicle_id = v.id
    JOIN users u ON b.user_id = u.id
    WHERE b.id = ?
  `).get(req.params.id);

  if (!booking || (booking.user_id !== req.session.user.id && !['admin', 'agent'].includes(req.session.user.role))) {
    return res.status(403).render('error', { title: 'Access Denied', message: 'Cannot view this invoice.' });
  }

  const days = Math.max(1, calcDays(booking.pickup_date, booking.return_date));
  res.render('invoice', { booking, days, addonsList: JSON.parse(booking.addons || '[]') });
});

// Profile & Password Reset (CRMS-12)
app.get('/profile', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  res.render('profile', { user, errors: {} });
});

app.post('/profile', requireAuth, (req, res) => {
  const { first_name, last_name, phone, license_no, license_expiry } = req.body;
  const errors = {};
  if (!first_name || !first_name.trim()) errors.first_name = 'First name is required.';
  if (!last_name || !last_name.trim()) errors.last_name = 'Last name is required.';
  if (!/^\d{10}$/.test((phone || '').replace(/\D/g, ''))) errors.phone = 'Phone must be 10 digits.';

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  if (Object.keys(errors).length > 0) {
    return res.render('profile', { user, errors });
  }

  db.prepare(`
    UPDATE users SET first_name = ?, last_name = ?, phone = ?, license_no = ?, license_expiry = ?
    WHERE id = ?
  `).run(first_name.trim(), last_name.trim(), phone.trim(), license_no || '', license_expiry || '', user.id);

  req.session.user.first_name = first_name.trim();
  req.session.user.last_name = last_name.trim();
  setFlash(req, 'success', 'Profile updated successfully.');
  res.redirect('/profile');
});

app.get('/forgot-password', (req, res) => {
  res.render('forgot_password', { resetLink: null, error: null });
});

app.post('/forgot-password', (req, res) => {
  const { email } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get((email || '').trim().toLowerCase());
  if (!user) {
    return res.render('forgot_password', { resetLink: null, error: 'If that email exists, a reset link has been generated.' });
  }
  const token = crypto.randomBytes(20).toString('hex');
  const expires = Date.now() + 60 * 60 * 1000; // 1 hour expiry (CRMS-12)
  db.prepare('UPDATE users SET reset_token = ?, reset_expires = ? WHERE id = ?').run(token, expires, user.id);
  const resetLink = `http://localhost:${PORT}/reset-password?token=${token}`;
  sendMockEmail(user.email, 'Password Reset', `Reset link (valid 1 hour): ${resetLink}`);
  res.render('forgot_password', { resetLink, error: null });
});

app.get('/reset-password', (req, res) => {
  const { token } = req.query;
  const user = db.prepare('SELECT * FROM users WHERE reset_token = ?').get(token || '');
  if (!user || user.reset_expires < Date.now()) {
    return res.render('reset_password', { token: '', valid: false, error: 'Reset link is invalid or expired.' });
  }
  res.render('reset_password', { token, valid: true, error: null });
});

app.post('/reset-password', (req, res) => {
  const { token, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE reset_token = ?').get(token || '');
  if (!user || user.reset_expires < Date.now()) {
    return res.render('reset_password', { token: '', valid: false, error: 'Reset link is invalid or expired.' });
  }
  if (!password || password.length < 8 || !/\d/.test(password)) {
    return res.render('reset_password', { token, valid: true, error: 'Password must be at least 8 characters and include a number.' });
  }
  db.prepare('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?')
    .run(bcrypt.hashSync(password, 10), user.id);
  setFlash(req, 'success', 'Password reset successful. Please log in.');
  res.redirect('/login');
});

// Auth Routes (CRMS-9, CRMS-10)
app.get('/login', (req, res) => {
  res.render('login', { error: null, errors: {} });
});

app.post('/login', (req, res) => {
  const { email, password } = req.body;
  const errors = {};
  if (!email || !email.trim()) errors.email = 'Email is required.';
  if (!password) errors.password = 'Password is required.';
  if (Object.keys(errors).length > 0) {
    return res.render('login', { error: null, errors });
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.render('login', { error: 'Incorrect email or password.', errors: {} });
  }

  req.session.user = {
    id: user.id,
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    role: user.role
  };

  if (user.role === 'admin') return res.redirect('/admin');
  if (user.role === 'agent') return res.redirect('/agent');
  return res.redirect('/');
});

app.get('/register', (req, res) => {
  res.render('register', { errors: {}, form: {} });
});

app.post('/register', (req, res) => {
  const { first_name, last_name, dob, email, phone, license_no, license_expiry, password, confirm_password } = req.body;
  const form = { first_name, last_name, dob, email, phone, license_no, license_expiry };
  const errors = {};

  if (!first_name || !first_name.trim()) errors.first_name = 'First name is required.';
  if (!last_name || !last_name.trim()) errors.last_name = 'Last name is required.';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = 'Valid email is required.';
  if (!password || password.length < 8 || !/\d/.test(password)) {
    errors.password = 'Password must be at least 8 characters and include a number.';
  }
  if (password !== confirm_password) {
    errors.confirm_password = 'Passwords do not match.';
  }
  if (phone && !/^\d{10}$/.test(phone.replace(/\D/g, ''))) {
    errors.phone = 'Phone must be 10 digits.';
  }
  if (dob) {
    const birth = new Date(dob);
    const age = (Date.now() - birth.getTime()) / (1000 * 60 * 60 * 24 * 365.25);
    if (age < 21) errors.dob = 'Customer must be at least 21 years old.';
  }

  if (!errors.email && email) {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
    if (existing) errors.email = 'An account with this email already exists.';
  }

  if (Object.keys(errors).length > 0) {
    return res.render('register', { errors, form });
  }

  db.prepare(`
    INSERT INTO users (first_name, last_name, dob, email, phone, license_no, license_expiry, password_hash, role)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'customer')
  `).run(
    first_name.trim(),
    last_name.trim(),
    dob || '',
    email.trim().toLowerCase(),
    (phone || '').trim(),
    (license_no || '').trim(),
    (license_expiry || '').trim(),
    bcrypt.hashSync(password, 10)
  );

  setFlash(req, 'success', 'Account created! Please log in.');
  res.redirect('/login');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

// Agent Portal: Check-out, Return, Late Fee, Damage & Vehicle Status (CRMS-13, CRMS-15, CRMS-16, CRMS-24, CRMS-25, CRMS-26)
app.get('/agent', requireRole('agent', 'admin'), (req, res) => {
  const searchRef = (req.query.ref || '').trim();
  let matchedBookings = db.prepare(`
    SELECT b.*, v.make, v.model, v.year, v.plate, v.status AS vehicle_status, u.first_name, u.last_name
    FROM bookings b
    JOIN vehicles v ON b.vehicle_id = v.id
    JOIN users u ON b.user_id = u.id
    WHERE b.status IN ('Confirmed', 'In Progress')
    ORDER BY b.id DESC
  `).all();

  if (searchRef) {
    const q = searchRef.toLowerCase();
    matchedBookings = matchedBookings.filter(b =>
      b.ref_code.toLowerCase().includes(q) || `${b.first_name} ${b.last_name}`.toLowerCase().includes(q)
    );
  }

  const vehicles = db.prepare(`SELECT * FROM vehicles WHERE status != 'Retired' ORDER BY id ASC`).all();
  const operations = db.prepare(`
    SELECT o.*, b.ref_code, v.make, v.model, v.plate
    FROM operations o
    JOIN bookings b ON o.booking_id = b.id
    JOIN vehicles v ON b.vehicle_id = v.id
    ORDER BY o.id DESC
  `).all();

  res.render('agent', { bookings: matchedBookings, vehicles, operations, searchRef });
});

app.post('/agent/vehicles', requireRole('agent', 'admin'), (req, res) => {
  const { make, model, year, plate, category, transmission, seats, daily_rate } = req.body;
  if (!make || !model || !year || !plate || !category || !daily_rate || Number(daily_rate) <= 0) {
    setFlash(req, 'danger', 'All vehicle fields are required and daily rate must be above 0.');
    return res.redirect('/agent');
  }
  const exists = db.prepare('SELECT id FROM vehicles WHERE UPPER(plate) = UPPER(?)').get(plate.trim());
  if (exists) {
    setFlash(req, 'danger', 'Duplicate license plate number rejected.');
    return res.redirect('/agent');
  }
  db.prepare(`
    INSERT INTO vehicles (make, model, year, plate, category, transmission, seats, daily_rate, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Available')
  `).run(make.trim(), model.trim(), Number(year), plate.trim().toUpperCase(), category, transmission || 'Automatic', Number(seats) || 5, Number(daily_rate));

  setFlash(req, 'success', `Vehicle ${make} ${model} added as Available.`);
  res.redirect('/agent');
});

app.post('/agent/vehicles/:id/status', requireRole('agent', 'admin'), (req, res) => {
  const { status, maintenance_reason } = req.body;
  if (!['Available', 'Rented', 'In Maintenance'].includes(status)) return res.redirect('/agent');
  db.prepare('UPDATE vehicles SET status = ?, maintenance_reason = ? WHERE id = ?')
    .run(status, status === 'In Maintenance' ? (maintenance_reason || 'Scheduled maintenance') : '', req.params.id);
  setFlash(req, 'success', `Vehicle status updated to ${status}.`);
  res.redirect('/agent');
});

app.post('/agent/checkout/:bookingId', requireRole('agent', 'admin'), (req, res) => {
  const { checkout_odometer, checkout_fuel } = req.body;
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.bookingId);
  if (!booking) return res.redirect('/agent');

  const nowStr = new Date().toISOString();
  db.prepare(`
    INSERT INTO operations (booking_id, checkout_odometer, checkout_fuel, checked_out_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(booking_id) DO UPDATE SET
      checkout_odometer = excluded.checkout_odometer,
      checkout_fuel = excluded.checkout_fuel,
      checked_out_at = excluded.checked_out_at
  `).run(booking.id, Number(checkout_odometer) || 10000, checkout_fuel || 'Full', nowStr);

  db.prepare(`UPDATE bookings SET status = 'In Progress' WHERE id = ?`).run(booking.id);
  db.prepare(`UPDATE vehicles SET status = 'Rented', maintenance_reason = '' WHERE id = ?`).run(booking.vehicle_id);

  setFlash(req, 'success', `Check-out completed for ${booking.ref_code}. Vehicle marked Rented.`);
  res.redirect('/agent');
});

app.post('/agent/return/:bookingId', requireRole('agent', 'admin'), (req, res) => {
  const { return_time, return_odometer, return_fuel, damage_desc, damage_cost, damage_photo_name, send_to_maintenance } = req.body;
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.bookingId);
  if (!booking) return res.redirect('/agent');

  const actualReturn = return_time || new Date().toISOString().slice(0, 16);
  const scheduledEnd = booking.return_date + 'T18:00';
  const lateFee = actualReturn > scheduledEnd ? 50 : 0;
  const dmgCost = Number(damage_cost) || 0;

  db.prepare(`
    INSERT INTO operations (booking_id, return_time, return_odometer, return_fuel, late_fee, damage_desc, damage_photo_name, damage_cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(booking_id) DO UPDATE SET
      return_time = excluded.return_time,
      return_odometer = excluded.return_odometer,
      return_fuel = excluded.return_fuel,
      late_fee = excluded.late_fee,
      damage_desc = excluded.damage_desc,
      damage_photo_name = excluded.damage_photo_name,
      damage_cost = excluded.damage_cost
  `).run(booking.id, actualReturn, Number(return_odometer) || 10150, return_fuel || 'Full', lateFee, damage_desc || '', damage_photo_name || '', dmgCost);

  const extraTotal = Number((booking.total_price + lateFee + dmgCost).toFixed(2));
  db.prepare(`UPDATE bookings SET status = 'Completed', total_price = ? WHERE id = ?`).run(extraTotal, booking.id);

  const nextStatus = send_to_maintenance === 'on' ? 'In Maintenance' : 'Available';
  db.prepare(`UPDATE vehicles SET status = ?, maintenance_reason = ? WHERE id = ?`)
    .run(nextStatus, nextStatus === 'In Maintenance' ? (damage_desc || 'Damage logged at return') : '', booking.vehicle_id);

  setFlash(req, 'success', `Return processed for ${booking.ref_code}. Late fee: $${lateFee.toFixed(2)} | Vehicle: ${nextStatus}.`);
  res.redirect('/agent');
});

// Admin Dashboard, Vehicle & User Management, CSV Export (CRMS-11, CRMS-15, CRMS-27)
app.get('/admin', requireRole('admin'), (req, res) => {
  const fromDate = req.query.from_date || '2026-01-01';
  const toDate = req.query.to_date || '2026-12-31';

  const revenueRow = db.prepare(`
    SELECT COALESCE(SUM(total_price), 0) AS rev, COUNT(*) AS booking_cnt
    FROM bookings
    WHERE payment_status = 'Paid' AND status != 'Cancelled'
      AND pickup_date >= ? AND return_date <= ?
  `).get(fromDate, toDate);

  const categories = ['Economy', 'SUV', 'Van', 'Luxury'];
  const utilization = categories.map(cat => {
    const total = db.prepare(`SELECT COUNT(*) AS cnt FROM vehicles WHERE category = ? AND status != 'Retired'`).get(cat).cnt;
    const active = db.prepare(`SELECT COUNT(*) AS cnt FROM vehicles WHERE category = ? AND status IN ('Rented', 'In Maintenance')`).get(cat).cnt;
    const rate = total > 0 ? Math.round((active / total) * 100) : 0;
    return { category: cat, total, active, rate };
  });

  const vehicles = db.prepare(`SELECT * FROM vehicles ORDER BY id ASC`).all();
  const bookings = db.prepare(`
    SELECT b.*, v.make, v.model, v.year, u.first_name, u.last_name, u.email
    FROM bookings b
    JOIN vehicles v ON b.vehicle_id = v.id
    JOIN users u ON b.user_id = u.id
    ORDER BY b.id DESC
  `).all();
  const users = db.prepare(`SELECT id, first_name, last_name, email, role FROM users ORDER BY id ASC`).all();

  res.render('admin', {
    revenue: Number(revenueRow.rev || 0),
    bookingCount: revenueRow.booking_cnt || 0,
    fromDate,
    toDate,
    utilization,
    vehicles,
    bookings,
    users
  });
});

app.post('/admin/vehicles/save', requireRole('admin'), (req, res) => {
  const { id, make, model, year, plate, category, transmission, seats, daily_rate, status } = req.body;
  if (!make || !model || !year || !category || !daily_rate || Number(daily_rate) <= 0) {
    setFlash(req, 'danger', 'Please provide valid vehicle details and a daily rate above 0.');
    return res.redirect('/admin');
  }

  if (id) {
    db.prepare(`
      UPDATE vehicles SET make = ?, model = ?, year = ?, category = ?, transmission = ?, seats = ?, daily_rate = ?, status = ?
      WHERE id = ?
    `).run(make.trim(), model.trim(), Number(year), category, transmission || 'Automatic', Number(seats) || 5, Number(daily_rate), status || 'Available', Number(id));
    setFlash(req, 'success', 'Vehicle updated.');
  } else {
    const cleanPlate = (plate || `BC-${Date.now().toString().slice(-4)}`).trim().toUpperCase();
    const dup = db.prepare('SELECT id FROM vehicles WHERE plate = ?').get(cleanPlate);
    if (dup) {
      setFlash(req, 'danger', 'Plate number already exists.');
      return res.redirect('/admin');
    }
    db.prepare(`
      INSERT INTO vehicles (make, model, year, plate, category, transmission, seats, daily_rate, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(make.trim(), model.trim(), Number(year), cleanPlate, category, transmission || 'Automatic', Number(seats) || 5, Number(daily_rate), status || 'Available');
    setFlash(req, 'success', 'New vehicle added.');
  }
  res.redirect('/admin');
});

app.post('/admin/vehicles/:id/retire', requireRole('admin'), (req, res) => {
  const activeBookings = db.prepare(`
    SELECT COUNT(*) AS cnt FROM bookings
    WHERE vehicle_id = ? AND status IN ('Confirmed', 'In Progress')
  `).get(req.params.id).cnt;

  if (activeBookings > 0) {
    setFlash(req, 'danger', 'Cannot retire a vehicle that has active or upcoming bookings.');
    return res.redirect('/admin');
  }

  db.prepare(`UPDATE vehicles SET status = 'Retired' WHERE id = ?`).run(req.params.id);
  setFlash(req, 'success', 'Vehicle retired from active search while preserving history.');
  res.redirect('/admin');
});

app.post('/admin/users/:id/role', requireRole('admin'), (req, res) => {
  const { role } = req.body;
  if (!['customer', 'agent', 'admin'].includes(role)) return res.redirect('/admin');
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  setFlash(req, 'success', `User role updated to ${role}.`);
  res.redirect('/admin');
});

app.get('/admin/export', requireRole('admin'), (req, res) => {
  const rows = db.prepare(`
    SELECT b.ref_code, b.invoice_no, u.email, v.make, v.model, b.pickup_date, b.return_date, b.total_price, b.status, b.payment_status
    FROM bookings b
    JOIN users u ON b.user_id = u.id
    JOIN vehicles v ON b.vehicle_id = v.id
    ORDER BY b.id DESC
  `).all();

  const header = 'RefCode,InvoiceNo,CustomerEmail,Make,Model,PickupDate,ReturnDate,TotalPrice,Status,PaymentStatus\n';
  const csvBody = rows.map(r =>
    [r.ref_code, r.invoice_no, r.email, r.make, r.model, r.pickup_date, r.return_date, r.total_price, r.status, r.payment_status]
      .map(val => `"${String(val || '').replace(/"/g, '""')}"`).join(',')
  ).join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="crms-bookings-report.csv"');
  res.send(header + csvBody);
});

db.readyPromise.then(() => {
  app.listen(PORT, () => {
    console.log(`DriveEasy CRMS running at http://localhost:${PORT}`);
  });
});

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

// Core business logic matching server.js (CRMS-9, CRMS-17, CRMS-18, CRMS-21)
const ADDON_PRICES = {
  'Child Seat': 10,
  'GPS': 8,
  'Extra Driver': 15
};
const TAX_RATE = 0.12;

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

function datesOverlap(existingPickup, existingReturn, requestedPickup, requestedReturn) {
  return !(existingReturn <= requestedPickup || existingPickup >= requestedReturn);
}

function isVehicleAvailableFromList(vehicle, bookings, pickupDate, returnDate, excludeBookingId = null) {
  if (!vehicle || vehicle.status !== 'Available') return false;
  const conflict = bookings.some(b => {
    if (b.vehicle_id !== vehicle.id) return false;
    if (excludeBookingId && b.id === excludeBookingId) return false;
    if (!['Confirmed', 'In Progress'].includes(b.status)) return false;
    return datesOverlap(b.pickup_date, b.return_date, pickupDate, returnDate);
  });
  return !conflict;
}

function isValidPassword(password) {
  return typeof password === 'string' && password.length >= 8 && /\d/.test(password);
}

describe('CRMS-21: Pricing & Tax Calculations', () => {
  it('calculates base rental and 12% tax without add-ons', () => {
    const days = calcDays('2026-10-12', '2026-10-15');
    assert.equal(days, 3);

    const res = calculatePricing(55, days, []);
    assert.equal(res.addonsTotal, 0);
    assert.equal(res.subtotal, 165);
    assert.equal(res.taxAmount, 19.8);
    assert.equal(res.totalPrice, 184.8);
  });

  it('includes daily add-ons and ignores unknown add-on names', () => {
    const res = calculatePricing(60, 2, ['Child Seat', 'GPS', 'UnknownAddon']);
    assert.deepEqual(res.validAddons, ['Child Seat', 'GPS']);
    assert.equal(res.addonsTotal, 36);
    assert.equal(res.subtotal, 156);
    assert.equal(res.taxAmount, 18.72);
    assert.equal(res.totalPrice, 174.72);
  });

  it('returns 0 days when return date is before or equal to pick-up date', () => {
    assert.equal(calcDays('2026-10-15', '2026-10-12'), 0);
    assert.equal(calcDays('2026-10-15', '2026-10-15'), 0);
  });
});

describe('CRMS-17 & CRMS-18: Availability & Double-Booking Prevention', () => {
  const car = { id: 1, status: 'Available' };
  const existingBookings = [
    { id: 10, vehicle_id: 1, pickup_date: '2026-10-12', return_date: '2026-10-15', status: 'Confirmed' },
    { id: 11, vehicle_id: 1, pickup_date: '2026-10-20', return_date: '2026-10-22', status: 'Cancelled' }
  ];

  it('blocks overlapping dates for an active booking', () => {
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-13', '2026-10-16'), false);
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-10', '2026-10-13'), false);
  });

  it('allows back-to-back bookings on return/pickup boundary dates and non-overlapping ranges', () => {
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-15', '2026-10-18'), true);
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-08', '2026-10-12'), true);
  });

  it('allows booking dates that previously belonged to a cancelled booking', () => {
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-20', '2026-10-22'), true);
  });

  it('excludes the current booking ID when modifying an existing reservation', () => {
    assert.equal(isVehicleAvailableFromList(car, existingBookings, '2026-10-12', '2026-10-16', 10), true);
  });

  it('blocks vehicles currently in Maintenance or Rented status', () => {
    const maintenanceCar = { id: 2, status: 'In Maintenance' };
    assert.equal(isVehicleAvailableFromList(maintenanceCar, [], '2026-11-01', '2026-11-03'), false);
  });
});

describe('CRMS-9: Password Validation & Hashing', () => {
  it('enforces at least 8 characters including at least one digit', () => {
    assert.equal(isValidPassword('Short1'), false);
    assert.equal(isValidPassword('NoNumbersHere'), false);
    assert.equal(isValidPassword('Customer123!'), true);
  });

  it('hashes passwords securely and verifies with bcryptjs', () => {
    const plain = 'Customer123!';
    const hash = bcrypt.hashSync(plain, 10);

    assert.notEqual(hash, plain);
    assert.equal(bcrypt.compareSync(plain, hash), true);
    assert.equal(bcrypt.compareSync('WrongPass1', hash), false);
  });
});

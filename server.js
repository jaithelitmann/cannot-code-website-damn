import 'dotenv/config';
import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';

const { MONGODB_URI, MANAGER_PASSWORD, JWT_SECRET, PORT = 3000 } = process.env;
if (!MONGODB_URI || !MANAGER_PASSWORD || !JWT_SECRET) throw new Error('Fill in your .env file first');

const money = { type: Number, default: 0 };
const Customer = mongoose.model('Customer', new mongoose.Schema({
  number: { type: Number, unique: true }, name: { type: String, required: true },
  balance: money, loan: money, card: money, cardLimit: money,
  cardApp: { limit: Number, by: String }, // waiting for the manager
  lastInterest: { type: Date, default: Date.now },
  history: [{ _id: false, at: { type: Date, default: Date.now }, what: String, amount: Number }]
}, { optimisticConcurrency: true })); // stops two tellers spending the same money
const Staff = mongoose.model('Staff', new mongoose.Schema({ username: { type: String, unique: true }, password: String }));
const Settings = mongoose.model('Settings', new mongoose.Schema({
  savingsRate: { type: Number, default: 0.5 }, // all rates are % per day
  loanRate: { type: Number, default: 2 },
  cardRate: { type: Number, default: 3 },
  loanOptions: { type: [Number], default: [500, 1000, 5000] }
}));
const getSettings = async () => (await Settings.findOne()) ?? Settings.create({});

const DAY = 86400000;
const round = n => Math.round(n * 100) / 100;
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const log = (a, what, amount) => { a.history.push({ what, amount }); if (a.history.length > 500) a.history.shift(); };

function addInterest(a, s) {
  const days = Math.floor((Date.now() - a.lastInterest) / DAY);
  if (days < 1) return;
  for (const [field, rate, label] of [['balance', s.savingsRate, 'Savings'], ['loan', s.loanRate, 'Loan'], ['card', s.cardRate, 'Card']]) {
    const gain = round(a[field] * ((1 + rate / 100) ** days - 1));
    if (gain > 0) { a[field] = round(a[field] + gain); log(a, `${label} interest`, gain); }
  }
  a.lastInterest = new Date(a.lastInterest.getTime() + days * DAY);
}

// load, apply interest, change, save; retry if someone else saved first
async function change(id, fn = () => {}) {
  for (let i = 0; i < 4; i++) {
    const a = await Customer.findById(id);
    if (!a) fail('Customer not found');
    addInterest(a, await getSettings());
    await fn(a);
    try { return await a.save(); }
    catch (e) { if (e.name !== 'VersionError') throw e; }
  }
  fail('Record is busy, try again');
}
const amountOf = v => { const n = round(Number(v)); if (!(n > 0 && n <= 1e9)) fail('Enter an amount above 0'); return n; };

async function staff(req, res, next) {
  try { req.user = jwt.verify((req.headers.authorization || '').slice(7), JWT_SECRET); }
  catch { return res.status(401).json({ error: 'Please log in again' }); }
  if (req.user.role === 'teller' && !(await Staff.exists({ username: req.user.name })))
    return res.status(401).json({ error: 'This teller login was removed' });
  next();
}
const managerOnly = (req, res, next) => req.user.role === 'manager' ? next() : res.status(403).json({ error: 'Manager only' });

const app = express();
app.use(express.json(), express.static('public'));
app.use('/api/login', rateLimit({ windowMs: 15 * 60000, limit: 15 }));

app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  let role = 'teller';
  if (username === 'manager') {
    if (password !== MANAGER_PASSWORD) fail('Wrong username or password');
    role = 'manager';
  } else {
    const t = await Staff.findOne({ username });
    if (!t || !(await bcrypt.compare(password, t.password))) fail('Wrong username or password');
  }
  res.json({ role, token: jwt.sign({ role, name: username }, JWT_SECRET, { expiresIn: '8h' }) });
});

app.use('/api', staff);

app.get('/api/data', async (req, res) => {
  for (const { _id } of await Customer.find({}, '_id')) await change(_id); // bring interest up to date
  res.json({
    customers: await Customer.find().sort('name'), settings: await getSettings(),
    staff: req.user.role === 'manager' ? (await Staff.find().sort('username')).map(t => t.username) : []
  });
});
app.post('/api/customers', async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2 || name.length > 40) fail('Name must be 2 to 40 characters');
  const last = await Customer.findOne().sort('-number');
  await Customer.create({ name, number: (last?.number ?? 1000) + 1 });
  res.json({});
});
app.post('/api/customers/:id/:action', async (req, res) => {
  const s = await getSettings();
  await change(req.params.id, a => {
    const act = req.params.action, n = amountOf(req.body.amount);
    const note = what => log(a, `${what} (by ${req.user.name})`, n);
    const spend = () => { if (n > a.balance) fail('Not enough money in the account'); a.balance = round(a.balance - n); };
    if (act === 'deposit') { a.balance = round(a.balance + n); note('Deposit'); }
    else if (act === 'withdraw') { spend(); note('Withdrawal'); }
    else if (act === 'loan') {
      if (!s.loanOptions.includes(n)) fail('That loan is not offered');
      if (a.loan > 0) fail('The current loan must be paid off first');
      a.loan = n; a.balance = round(a.balance + n); note('Loan issued');
    } else if (act === 'repay') {
      if (n > a.loan) fail('That is more than is owed');
      spend(); a.loan = round(a.loan - n); note('Loan payment');
    } else if (act === 'apply') {
      if (a.cardApp?.limit) fail('An application is already waiting');
      a.cardApp = { limit: n, by: req.user.name }; note('Card application');
    } else if (act === 'charge') {
      if (a.card + n > a.cardLimit) fail('Over the card limit, or no card');
      a.card = round(a.card + n); note('Card purchase');
    } else if (act === 'paycard') {
      if (n > a.card) fail('That is more than is owed');
      spend(); a.card = round(a.card - n); note('Card payment');
    } else fail('Unknown action');
  });
  res.json({});
});

const boss = express.Router();
boss.use(managerOnly);
boss.post('/applications/:id', async (req, res) => {
  await change(req.params.id, a => {
    const limit = a.cardApp?.limit;
    if (!limit) fail('No application waiting');
    if (req.body.approve) a.cardLimit = limit;
    log(a, `Card ${req.body.approve ? 'approved' : 'declined'}`, limit);
    a.cardApp = undefined;
  });
  res.json({});
});
boss.patch('/customers/:id', async (req, res) => {
  await change(req.params.id, a => {
    for (const f of ['balance', 'loan', 'card', 'cardLimit']) {
      const v = req.body[f];
      if (v === undefined || v === '') continue;
      const n = round(Number(v));
      if (!(n >= 0 && n <= 1e9)) fail('Values must be 0 or more');
      a[f] = n; log(a, `Manager set ${f}`, n);
    }
  });
  res.json({});
});
boss.delete('/customers/:id', async (req, res) => { await Customer.findByIdAndDelete(req.params.id); res.json({}); });
boss.post('/staff', async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^[a-z0-9_]{2,20}$/.test(username) || username === 'manager') fail('Username: 2-20 letters, numbers or _, not "manager"');
  if (password.length < 6) fail('Password needs 6 or more characters');
  if (await Staff.exists({ username })) fail('That username is taken');
  await Staff.create({ username, password: await bcrypt.hash(password, 10) });
  res.json({});
});
boss.delete('/staff/:username', async (req, res) => { await Staff.deleteOne({ username: req.params.username }); res.json({}); });
boss.put('/settings', async (req, res) => {
  const s = await getSettings();
  // settle interest at the old rates before changing them
  for (const { _id } of await Customer.find({}, '_id')) await change(_id);
  for (const f of ['savingsRate', 'loanRate', 'cardRate']) {
    const n = Number(req.body[f]);
    if (!(n >= 0 && n <= 100)) fail('Rates must be 0 to 100');
    s[f] = n;
  }
  s.loanOptions = String(req.body.loanOptions).split(',').map(amountOf);
  await s.save();
  res.json({});
});
app.use('/api/manager', boss);
app.use((e, req, res, next) => {
  if (!e.status) console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
});

await mongoose.connect(MONGODB_URI);
app.listen(PORT, () => console.log(`Bank open on http://localhost:${PORT}`));

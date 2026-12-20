import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { randomUUID } from 'node:crypto';

const app = express();
const PORT = process.env.PORT || 3000; // Hosting platforms may inject PORT.
const OPB_API_KEY = process.env.OPB_API_KEY;
const OPB_BASE_URL = 'https://optimapaybridge.com/api/v1';
const COUNTRY = 'ZM';
const CURRENCY = 'ZMW';
const REQUEST_TIMEOUT_MS = 25000;

app.disable('x-powered-by');
app.use(cors({ origin: true, methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Idempotency-Key'] }));
app.use(express.json({ limit: '32kb' }));

function sendError(res, status, message, details) {
  const payload = { success: false, message: message || 'Request failed.' };
  if (details !== undefined) payload.details = details;
  return res.status(status).json(payload);
}

function normalizeZambianPhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.startsWith('00260')) digits = digits.slice(2);
  if (digits.startsWith('260')) return digits;
  if (digits.startsWith('0')) return `260${digits.slice(1)}`;
  return `260${digits}`;
}

function validZambianPhone(phone) {
  // Zambia mobile numbers are represented as 260 followed by nine digits.
  return /^260\d{9}$/.test(phone);
}

async function opbRequest(path, { method = 'GET', body, idempotencyKey } = {}) {
  if (!OPB_API_KEY) {
    const error = new Error('Backend is not configured: OPB_API_KEY is missing.');
    error.status = 503;
    throw error;
  }

  const headers = {
    Authorization: `Bearer ${OPB_API_KEY}`,
    Accept: 'application/json'
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  let response;
  try {
    response = await fetch(`${OPB_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const wrapped = new Error(timeout
      ? 'OptimaPayBridge did not respond before the request timed out. Do not create a new payment; retry the same request with the same Idempotency-Key or check its status if you have a reference.'
      : `Could not connect to OptimaPayBridge: ${error.message}`);
    wrapped.status = 502;
    throw wrapped;
  }

  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw || `OptimaPayBridge returned HTTP ${response.status}.` }; }

  return { status: response.status, data };
}

app.get('/api/health', (_req, res) => {
  res.json({ success: true, service: 'OptimaPayBridge Zambia backend', country: COUNTRY, currency: CURRENCY });
});

// Create a Zambia mobile-money collection. The upstream API's idempotency key
// must be reused for retries of the same logical payment.
app.post('/api/payments', async (req, res) => {
  const amount = Number(req.body?.amount);
  const rawPhone = String(req.body?.phone ?? '').trim();
  const idempotencyKey = String(req.get('Idempotency-Key') ?? '').trim();
  const merchantReference = String(req.body?.reference ?? `ZM-${Date.now()}-${randomUUID().slice(0, 8)}`).trim();

  if (!Number.isFinite(amount) || amount < 1 || amount > 999999999) {
    return sendError(res, 400, 'Enter an amount between 1 and 999,999,999 ZMW.');
  }
  if (!rawPhone || rawPhone.length > 30) return sendError(res, 400, 'Enter a valid Zambian mobile-money phone number.');
  const phone = normalizeZambianPhone(rawPhone);
  if (!validZambianPhone(phone)) {
    return sendError(res, 400, 'Invalid Zambian phone number. Use 09XXXXXXXX, 07XXXXXXXX, 260XXXXXXXXX or +260XXXXXXXXX.');
  }
  if (!idempotencyKey || idempotencyKey.length > 150) {
    return sendError(res, 400, 'A valid Idempotency-Key header is required (maximum 150 characters).');
  }
  if (!merchantReference || merchantReference.length > 100) {
    return sendError(res, 400, 'Payment reference is required and must not exceed 100 characters.');
  }

  try {
    const result = await opbRequest('/payments', {
      method: 'POST',
      idempotencyKey,
      body: { amount, country: COUNTRY, currency: CURRENCY, phone, reference: merchantReference }
    });
    return res.status(result.status).json(result.data);
  } catch (error) {
    return sendError(res, error.status || 502, error.message);
  }
});

app.get('/api/payments/:reference', async (req, res) => {
  const reference = String(req.params.reference ?? '').trim();
  if (!reference || reference.length > 150 || !/^[a-zA-Z0-9._-]+$/.test(reference)) {
    return sendError(res, 400, 'Invalid payment reference.');
  }
  try {
    const result = await opbRequest(`/payments/${encodeURIComponent(reference)}`);
    return res.status(result.status).json(result.data);
  } catch (error) {
    return sendError(res, error.status || 502, error.message);
  }
});

app.get('/api/balance', async (_req, res) => {
  try {
    const result = await opbRequest('/balance');
    return res.status(result.status).json(result.data);
  } catch (error) {
    return sendError(res, error.status || 502, error.message);
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && 'body' in err) return sendError(res, 400, 'Request body must contain valid JSON.');
  console.error('Unhandled server error:', err.message);
  return sendError(res, 500, 'An unexpected backend error occurred.');
});

app.listen(PORT, () => {
  console.log(`OptimaPayBridge Zambia backend listening on port ${PORT}`);
  if (!OPB_API_KEY) console.warn('OPB_API_KEY is not configured. Add it to the deployment environment.');
});

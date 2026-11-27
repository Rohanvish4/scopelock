import { randomUUID, randomBytes } from 'node:crypto';

/** Throw an HTTP-aware error with a status code. */
export const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};

/** Generate a cryptographically random 24-byte hex capability token. */
export const token = () => randomBytes(24).toString('hex');

const text = (value, label, max = 300, required = true) => {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max) {
    fail(`${label} must be ${required ? '1–' : '0–'}${max} characters`);
  }
  return value.trim();
};

const now = () => new Date().toISOString();

export const projects = [
  {
    id: 'acme-mobile',
    name: 'Acme mobile app',
    client: 'Acme Technologies',
    currency: 'INR',
    rate: 1500,
    scope:
      'Android app with email/password sign-in, product catalog and basic order history. Excludes social sign-in, push notifications, analytics dashboard and payment integrations.',
  },
  {
    id: 'north-web',
    name: 'Studio North website',
    client: 'Studio North',
    currency: 'USD',
    rate: 100,
    scope:
      'Five-page marketing site with contact form. Excludes custom integrations, membership and ecommerce.',
  },
];

/** Create the initial workspace state. */
export function seed() {
  return { projects, orders: [], activity: [] };
}

/** Strip internal tokens/idempotency keys before exposing an order publicly. */
export function publicOrder(order) {
  const { shareToken, requestId, ...rest } = order;
  return rest;
}

/** Prepend an audit trail event for a change order. */
export function audit(state, order, message, actor) {
  const entry = {
    id: randomUUID(),
    orderId: order.id,
    message,
    actor,
    at: now(),
  };
  state.activity.unshift(entry);
  return entry;
}

/** Validate and normalize change order input, computing line amounts in minor units. */
export function validate(state, input) {
  const project = state.projects.find((p) => p.id === input.projectId);
  if (!project) fail('Unknown project');

  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 20) {
    fail('Provide 1–20 line items');
  }

  const items = input.items.map((item) => {
    const { hours, rate } = item;
    if (
      !Number.isFinite(hours) ||
      hours <= 0 ||
      hours > 1000 ||
      !Number.isFinite(rate) ||
      rate < 0 ||
      rate > 1_000_000
    ) {
      fail('Invalid hours or rate');
    }
    if (
      Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-6 ||
      Math.abs(rate * 100 - Math.round(rate * 100)) > 1e-6
    ) {
      fail('Use up to two decimal places');
    }
    return {
      name: text(item.name, 'Item', 150),
      hours,
      rate,
      amountMinor: Math.round(hours * Math.round(rate * 100)),
    };
  });

  const { days } = input;
  if (!Number.isInteger(days) || days < 0 || days > 365) {
    fail('Timeline must be 0–365 days');
  }

  return {
    projectId: project.id,
    client: project.client,
    currency: project.currency,
    title: text(input.title, 'Title', 150),
    summary: text(input.summary, 'Summary', 3000),
    items,
    days,
    totalMinor: items.reduce((sum, item) => sum + item.amountMinor, 0),
  };
}

/** Create a new draft change order, honoring optional requestId idempotency. */
export function create(state, input, actor = 'Human') {
  const key = input.requestId === undefined ? null : text(input.requestId, 'Request ID', 100);
  if (key) {
    const existing = state.orders.find((o) => o.requestId === key);
    if (existing) return existing;
  }

  if (state.orders.length >= 200) {
    fail('Demo workspace limit reached', 409);
  }

  const order = {
    ...validate(state, input),
    id: randomUUID(),
    number: `CO-${String(state.orders.length + 1).padStart(3, '0')}`,
    status: 'draft',
    version: 1,
    source: actor,
    requestId: key,
    createdAt: now(),
    updatedAt: now(),
    shareToken: null,
  };

  state.orders.unshift(order);
  audit(state, order, 'Draft created', actor);
  return order;
}

/** Find a change order by ID or throw 404. */
export function find(state, id) {
  const order = state.orders.find((x) => x.id === id);
  if (!order) fail('Change order not found', 404);
  return order;
}

/** Update an existing draft change order with optimistic version locking. */
export function edit(state, id, input, actor = 'Human') {
  const order = find(state, id);
  if (order.status !== 'draft') {
    fail('Only drafts can be edited. Published terms are locked.', 409);
  }
  if (input.version !== order.version) {
    fail('This draft changed. Reload and try again.', 409);
  }

  Object.assign(order, validate(state, input), {
    updatedAt: now(),
    version: order.version + 1,
  });
  audit(state, order, 'Draft updated', actor);
  return order;
}

/** Publish a draft change order and generate its private client review token. */
export function publish(state, id, version) {
  const order = find(state, id);
  if (order.status !== 'draft' || order.version !== version) {
    fail('Draft changed or already published', 409);
  }

  Object.assign(order, {
    status: 'pending',
    shareToken: token(),
    version: order.version + 1,
    updatedAt: now(),
  });
  audit(state, order, 'Published for client review', 'Human');
  return order;
}

/** Record an immutable client approval or rejection via capability token. */
export function decide(state, shareToken, input) {
  const order = state.orders.find((x) => x.shareToken === shareToken);
  if (!order) fail('Approval link not found', 404);
  if (order.status !== 'pending') fail('Decision already recorded', 409);
  if (!['approved', 'rejected'].includes(input.decision)) fail('Invalid decision');

  order.decision = {
    name: text(input.name, 'Name', 100),
    note: text(input.note ?? '', 'Note', 1000, false),
    at: now(),
  };
  order.status = input.decision;
  order.version += 1;
  order.updatedAt = now();
  audit(state, order, `Client ${input.decision} change order`, 'Client');
  return order;
}

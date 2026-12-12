// Runs the real create-issue route and the real webhook processor against one
// shared in-memory database, so races between the two are exercised together.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

// ponytail: just enough of the Supabase query builder for these two modules.
// An unsupported method throws, so a new query shape fails loudly here.
function memoryDb(seed) {
  const tables = structuredClone(seed);
  let nextId = 1000;
  const db = { tables, failWhen: () => false };
  const time = (v) => Date.parse(v);
  const predicate = (column, op, value) => ({
    eq: (r) => r[column] === value,
    is: (r) => (r[column] ?? null) === value,
    lt: (r) => r[column] != null && time(r[column]) < time(value),
  })[op];

  db.from = (table) => {
    const q = { table, op: 'select', values: null, preds: [], returning: false, single: false };
    const b = {
      select() { if (q.op !== 'select') q.returning = true; return b; },
      insert(values) { q.op = 'insert'; q.values = values; return b; },
      upsert(values, options) { q.op = 'upsert'; q.values = values; q.conflict = options.onConflict.split(','); return b; },
      update(values) { q.op = 'update'; q.values = values; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(column, value) { q.preds.push(predicate(column, 'eq', value)); return b; },
      is(column, value) { q.preds.push(predicate(column, 'is', value)); return b; },
      or(filter) {
        const any = filter.split(',').map((part) => {
          const [column, op, ...rest] = part.split('.');
          const value = rest.join('.');
          return predicate(column, op, value === 'null' ? null : value);
        });
        q.preds.push((r) => any.some((p) => p(r)));
        return b;
      },
      contains(column, value) {
        q.preds.push((r) => Object.entries(value).every(([key, expected]) => r[column]?.[key] === expected));
        return b;
      },
      limit() { return b; },
      single() { q.single = true; return b; },
      maybeSingle() { q.single = true; return b; },
      then(resolve, reject) { return Promise.resolve().then(() => run(q)).then(resolve, reject); },
    };
    return b;
  };

  function run(q) {
    if (db.failWhen(q)) return { data: null, error: { message: `${q.table} ${q.op} failed` } };
    const rows = (tables[q.table] ??= []);
    const matches = rows.filter((r) => q.preds.every((p) => p(r)));
    let out;
    if (q.op === 'select') {
      out = q.table === 'tasks'
        ? matches.map((r) => ({ ...r, projects: tables.projects.find((p) => p.id === r.project_id) }))
        : matches.map((r) => ({ ...r }));
      if (q.table === 'task_assignments') out = [];
      return { data: q.single ? out[0] ?? null : out, error: null };
    }
    if (q.op === 'insert') {
      out = [].concat(q.values).map((v) => ({ id: nextId++, ...v }));
      rows.push(...out);
    } else if (q.op === 'upsert') {
      const existing = rows.find((r) => q.conflict.every((c) => r[c] === q.values[c]));
      out = [existing ? Object.assign(existing, q.values) : { id: nextId++, ...q.values }];
      if (!existing) rows.push(out[0]);
    } else if (q.op === 'update') {
      out = matches.map((r) => Object.assign(r, q.values));
    } else {
      tables[q.table] = rows.filter((r) => !matches.includes(r));
      out = matches;
    }
    const data = q.returning ? out.map((r) => ({ ...r })) : null;
    return { data: q.single ? data?.[0] ?? null : data, error: null };
  }
  return db;
}

async function harness(t, seedTasks) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T12:00:00Z') });
  const db = memoryDb({
    projects: [{ id: 'project', projectName: 'Project', github_repo: 'org/repo' }],
    tasks: seedTasks.map((task) => ({
      project_id: 'project', created_by: 'portal-user', github_issue_number: null, github_issue_url: null,
      github_push_pending_at: null, synced_from_github: false, ...task,
    })),
  });
  const pushMarker = await loadTypeScript(new URL('../src/lib/github/pushMarker.ts', import.meta.url), {});
  const gates = new Map();
  const notifications = [];
  const created = new Map();
  let nextIssue = 101;

  const { POST } = await loadTypeScript(new URL('../src/app/api/github/create-issue/route.ts', import.meta.url), {
    'next/server': { NextRequest: Request, NextResponse: Response },
    '@/lib/supabase/server': { createClient: async () => ({ ...db, auth: { getUser: async () => ({ data: { user: { id: 'user' } }, error: null }) } }) },
    '@/lib/github/githubApp': { getInstallationClient: async () => { throw new Error('Unexpected app fallback'); } },
    '@/lib/github/pushMarker': pushMarker,
    '@/lib/github/userOctokit': {
      getUserOctokit: async () => ({
        request: async (_route, { title, body }) => {
          const number = nextIssue++;
          const issue = { id: number, node_id: `node-${number}`, number, title, body, state: 'open', assignees: [],
            html_url: `https://github.com/org/repo/issues/${number}` };
          const taskId = seedTasks.find((task) => task.name === title).id;
          created.set(taskId, issue);
          await gates.get(taskId)?.(issue);
          return { data: issue };
        },
      }),
    },
    '@/lib/permissions/githubAccess': { userCanActOnTaskIssue: async () => ({ allowed: true }) },
  });
  const { processEvent } = await loadTypeScript(new URL('../src/lib/services/githubWebhookProcessor.ts', import.meta.url), {
    './notificationService': {
      mapNotificationAction: (type, action) => `${type}_${action}`,
      dispatchNotifications: async (_supabase, _projectId, event) => { notifications.push(event); },
    },
    '@/lib/github/pushMarker': pushMarker,
  });

  return {
    db,
    created,
    notifications,
    task: (id) => db.tables.tasks.find((task) => task.id === id),
    tick: (ms) => t.mock.timers.tick(ms),
    push: (taskId) => POST(new Request('http://localhost/api/github/create-issue', {
      method: 'POST', body: JSON.stringify({ taskId }),
    })),
    // Pause a task's push right after GitHub creates its issue.
    hold(taskId) {
      let release;
      let reached;
      const created = new Promise((resolve) => { reached = resolve; });
      const released = new Promise((resolve) => { release = resolve; });
      gates.set(taskId, async (issue) => { reached(issue); await released; });
      return { created, release };
    },
    deliverOpened: (issue, deliveryId = `delivery-${issue.number}`) => processEvent(db, {
      deliveryId, eventType: 'issues',
      payload: { action: 'opened', repository: { full_name: 'org/repo' }, issue },
    }),
  };
}

test('concurrent pushes in one project each link their own issue, even when a webhook wins the race', async (t) => {
  const h = await harness(t, [
    { id: 1, name: 'Task A', description: 'A details' },
    { id: 2, name: 'Task B', description: 'B details' },
  ]);
  const a = h.hold(1);
  const b = h.hold(2);

  const pushA = h.push(1);
  const issueA = await a.created;
  h.tick(1_000); // B claims later, so B is the "most recently pending" task.
  const pushB = h.push(2);
  const issueB = await b.created;

  await h.deliverOpened(issueA); // A's webhook arrives before A's route saves its link.
  a.release();
  b.release();
  const responses = await Promise.all([pushA, pushB]);
  await h.deliverOpened(issueB);

  assert.deepEqual(responses.map((r) => r.status), [200, 200]);
  assert.equal(h.task(1).github_issue_number, issueA.number);
  assert.equal(h.task(2).github_issue_number, issueB.number);
  assert.equal(h.db.tables.tasks.length, 2, 'no duplicate task is imported for either issue');
  assert.equal(h.task(1).github_push_pending_at, null);
  assert.equal(h.task(2).github_push_pending_at, null);
  assert.equal(h.task(1).description, 'A details', 'the hidden marker never reaches the portal description');
  assert.deepEqual(h.notifications.map((n) => n.description), ['A details', 'B details'], 'nor chat notifications');
});

test('when the route fails to save its link, the webhook still links the issue instead of importing a duplicate', async (t) => {
  const h = await harness(t, [{ id: 1, name: 'Task A', description: 'A details' }]);
  h.db.failWhen = (q) => q.table === 'tasks' && q.op === 'update'
    && q.values.github_issue_number && !('synced_from_github' in q.values);

  const response = await h.push(1);
  assert.equal(response.status, 500);
  assert.ok(h.task(1).github_push_pending_at, 'the lock stays so the webhook can find the task');

  h.db.failWhen = () => false;
  await h.deliverOpened(h.created.get(1));
  assert.equal(h.task(1).github_issue_number, 101);
  assert.equal(h.task(1).github_push_pending_at, null);
  assert.equal(h.db.tables.tasks.length, 1);
});

test('an issue whose marker does not match an active push is imported, not linked', async (t) => {
  const h = await harness(t, [{ id: 1, name: 'Task A', description: 'A details', github_push_pending_at: '2026-12-11T11:59:59.000Z' }]);
  const forged = {
    id: 500, node_id: 'node-500', number: 500, title: 'Forged', state: 'open', assignees: [],
    html_url: 'https://github.com/org/repo/issues/500',
    body: 'hi\n\n<!-- sunshine-push task=1 at=2026-12-11T11:00:00.000Z -->',
  };
  await h.deliverOpened(forged);
  assert.equal(h.task(1).github_issue_number, null, 'a stale or guessed marker cannot claim the task');
  assert.equal(h.task(1).github_push_pending_at, '2026-12-11T11:59:59.000Z');
  const imported = h.db.tables.tasks.find((task) => task.github_issue_number === 500);
  assert.equal(imported.description, 'hi');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const issue = {
  id: 123, node_id: 'issue-node', number: 10, title: 'Issue title', body: 'Details',
  html_url: 'https://github.com/org/repo/issues/10', state: 'open',
  assignees: [{ login: 'Developer' }],
};
const issueEvent = (action) => ({
  deliveryId: 'delivery', eventType: 'issues',
  payload: { action, repository: { full_name: 'org/repo' }, issue },
});
const pushedIssueEvent = () => {
  const event = issueEvent('opened');
  event.payload.issue = { ...issue, body: 'Details\n\n<!-- sunshine-push task=42 at=2026-12-11T12:00:00.000Z -->' };
  return event;
};
const prEvent = (action = 'opened') => ({
  deliveryId: 'delivery', eventType: 'pull_request',
  payload: { action, repository: { full_name: 'org/repo' }, pull_request: {
    id: 456, node_id: 'pr-node', number: 20, title: 'PR title', body: 'Closes #10',
    html_url: 'https://github.com/org/repo/pull/20', merged: true,
  } },
});

const step = (table, operation, data = null, context = '') => ({ table, operation, data, context });
const initial = () => [
  step('projects', 'select', { id: 'project' }, 'project lookup'),
  step('github_integrations', 'upsert', { id: 7 }, 'github_integrations upsert'),
];
const existingTask = () => step('tasks', 'select', { id: 42 }, 'task lookup');
const assignments = () => [
  step('task_assignments', 'delete', null, 'clearing assignments'),
  step('profiles', 'select', [{ id: 'profile' }], 'assignee profile lookup'),
  step('task_assignments', 'insert', null, 'saving assignments'),
];
const completed = () => ({ ...step('github_integrations', 'update'), values: { processed: true } });
const recorded = () => ({ ...step('github_integrations', 'update'), values: { processed: false, processed_at: null } });

function database(steps, state = { processed: false, processed_at: null, error_message: null }) {
  const calls = [];
  const queue = [...steps];
  const client = {
    from(table) {
      const query = { table, operation: 'select', values: null, filters: [] };
      const builder = {
        select() { return builder; },
        upsert(values) { query.operation = 'upsert'; query.values = values; return builder; },
        update(values) { query.operation = 'update'; query.values = values; return builder; },
        insert(values) { query.operation = 'insert'; query.values = values; return builder; },
        delete() { query.operation = 'delete'; return builder; },
        eq(...args) { query.filters.push(args); return builder; },
        is(...args) { query.filters.push(args); return builder; },
        not(...args) { query.filters.push(args); return builder; },
        gte(...args) { query.filters.push(args); return builder; },
        in(...args) { query.filters.push(args); return builder; },
        contains(...args) { query.filters.push(args); return builder; },
        order() { return builder; },
        limit() { return builder; },
        maybeSingle() { return builder; },
        single() { return builder; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            calls.push(query);
            const expected = queue.shift();
            assert.ok(expected, `Unexpected query: ${table} ${query.operation}`);
            assert.equal(table, expected.table);
            assert.equal(query.operation, expected.operation);
            for (const [key, value] of Object.entries(expected.values ?? {})) {
              assert.deepEqual(query.values[key], value);
            }
            if (expected.throws) throw new Error(expected.throws);
            if (expected.error) return { data: null, error: { message: expected.error } };
            if (table === 'github_integrations') Object.assign(state, query.values);
            return { data: expected.data, error: null };
          }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client, calls, state, assertComplete: () => assert.equal(queue.length, 0, 'All expected queries must run') };
}

async function processor(options = {}) {
  const notifications = [];
  const pushMarker = await loadTypeScript(new URL('../src/lib/github/pushMarker.ts', import.meta.url), {});
  const { processEvent } = await loadTypeScript(new URL('../src/lib/services/githubWebhookProcessor.ts', import.meta.url), {
    '@/lib/github/pushMarker': pushMarker,
    './notificationService': {
      mapNotificationAction: (type, action) => ['assigned', 'unassigned'].includes(action) ? null : `${type}_${action}`,
      dispatchNotifications: async (...args) => {
        notifications.push(args);
        if (options.notificationFails) throw new Error('Notification outage');
      },
    },
  });
  return { processEvent, notifications };
}

const scenarios = [
  { name: 'edited issue', event: issueEvent('edited'), steps: [
    existingTask(), step('tasks', 'update', null, 'updating task'),
  ] },
  { name: 'closed issue', event: issueEvent('closed'), steps: [
    existingTask(), step('tasks', 'update', null, 'closing task'),
  ] },
  { name: 'assigned issue', event: issueEvent('assigned'), steps: [existingTask(), ...assignments()] },
  { name: 'new issue', event: issueEvent('opened'), steps: [
    step('tasks', 'select', null, 'task lookup'),
    step('tasks', 'upsert', { id: 42 }, 'task upsert'),
    step('github_integrations', 'update', null, 'linking integration'),
    ...assignments(), step('activity_log', 'select', null, 'activity log lookup'),
    step('activity_log', 'insert', null, 'activity log insert'),
  ] },
  { name: 'pending push bounce-back', event: pushedIssueEvent(), steps: [
    step('tasks', 'select', null, 'task lookup'),
    { ...step('tasks', 'update', [{ id: 42 }], 'linking pushed task'), values: { github_issue_number: 10, github_push_pending_at: null } },
    step('tasks', 'update', null, 'updating task'),
    step('github_integrations', 'update', null, 'linking integration'),
  ] },
  { name: 'pull request', event: prEvent(), steps: [
    existingTask(), step('tasks', 'update', null, 'updating task'),
  ] },
  { name: 'existing imported issue', event: issueEvent('opened'), steps: [
    step('tasks', 'select', { id: 42, synced_from_github: true, created_by: null }, 'task lookup'),
    step('tasks', 'update', null, 'updating task'),
    step('github_integrations', 'update', null, 'linking integration'),
    ...assignments(), step('activity_log', 'select', null, 'activity log lookup'),
    step('activity_log', 'insert', null, 'activity log insert'),
  ] },
];

for (const scenario of scenarios) {
  for (let index = 0; index < scenario.steps.length; index++) {
    const failed = scenario.steps[index];
    test(`${scenario.name}: ${failed.context} error keeps the event unprocessed`, async () => {
      const db = database([
        ...initial(), ...scenario.steps.slice(0, index),
        { ...failed, error: 'database outage' }, recorded(),
      ]);
      const p = await processor();
      await assert.rejects(p.processEvent(db.client, scenario.event), (error) => {
        assert.ok(error.message.includes(failed.context), error.message);
        assert.match(error.message, /database outage/);
        return true;
      });
      assert.equal(db.state.processed, false);
      assert.equal(db.state.processed_at, null);
      assert.ok(db.state.error_message.includes(failed.context));
      assert.equal(db.calls.some((q) => q.values?.processed === true), false);
      assert.equal(p.notifications.length, 0);
      db.assertComplete();
    });
  }

  test(`${scenario.name}: successful writes precede processed=true`, async () => {
    const db = database([...initial(), ...scenario.steps, completed()]);
    const p = await processor();
    await p.processEvent(db.client, scenario.event);
    assert.equal(db.state.processed, true);
    assert.ok(db.state.processed_at);
    assert.equal(db.calls.at(-1).values.processed, true);
    db.assertComplete();
  });
}

test('a failed final processed write is recorded and remains eligible for recovery', async () => {
  const db = database([...initial(), ...scenarios[0].steps,
    { ...completed(), error: 'commit unavailable' }, recorded(),
  ]);
  const p = await processor();
  await assert.rejects(p.processEvent(db.client, issueEvent('edited')), /marking delivery delivery processed failed: commit unavailable/);
  assert.equal(db.state.processed, false);
  assert.equal(db.state.processed_at, null);
  assert.match(db.state.error_message, /commit unavailable/);
  assert.equal(p.notifications.length, 0);
  db.assertComplete();
});

test('recovery succeeds after a transient write failure and clears the previous error', async () => {
  const p = await processor();
  const failed = database([...initial(), existingTask(),
    { ...step('tasks', 'update'), error: 'temporary outage' }, recorded(),
  ]);
  await assert.rejects(p.processEvent(failed.client, issueEvent('edited')), /temporary outage/);
  assert.equal(failed.state.processed, false);
  const retry = database([...initial(), ...scenarios[0].steps, completed()], failed.state);
  await p.processEvent(retry.client, { ...issueEvent('edited'), existingId: 7 });
  assert.equal(retry.state.processed, true);
  assert.equal(retry.state.error_message, null);
  assert.equal(p.notifications.length, 1);
  failed.assertComplete();
  retry.assertComplete();
});

test('failure recording errors include both the original failure and persistence failure', async () => {
  const db = database([...initial(), existingTask(),
    { ...step('tasks', 'update'), error: 'original outage' },
    { ...recorded(), error: 'error log outage' },
  ]);
  const p = await processor();
  await assert.rejects(p.processEvent(db.client, issueEvent('edited')), (error) => {
    assert.match(error.message, /recording failure for delivery delivery failed: error log outage/);
    assert.match(error.message, /original error: updating task 42 from issue #10 failed: original outage/);
    return true;
  });
  assert.equal(db.state.processed, false);
  db.assertComplete();
});

for (const [name, steps, pattern] of [
  ['project lookup', [{ ...initial()[0], error: 'lookup outage' }], /project lookup failed.*lookup outage/],
  ['integration registration', [initial()[0], { ...initial()[1], error: 'registration outage' }], /upsert failed.*registration outage/],
  ['empty integration result', [initial()[0], { ...initial()[1], data: null }], /upsert failed.*no row returned/],
]) {
  test(`${name} fails explicitly before any task writes`, async () => {
    const db = database(steps);
    const p = await processor();
    await assert.rejects(p.processEvent(db.client, issueEvent('opened')), pattern);
    assert.equal(db.calls.some((q) => q.table === 'tasks'), false);
    db.assertComplete();
  });
}

test('a task upsert with no returned row cannot mark the event processed', async () => {
  const db = database([...initial(), ...scenarios[3].steps.slice(0, 1),
    step('tasks', 'upsert'), recorded(),
  ]);
  const p = await processor();
  await assert.rejects(p.processEvent(db.client, issueEvent('opened')), /task upsert failed.*no row returned/);
  assert.equal(db.state.processed, false);
  db.assertComplete();
});

test('a thrown database exception is also recorded for recovery', async () => {
  const db = database([...initial(), existingTask(),
    { ...step('tasks', 'update'), throws: 'Connection reset' }, recorded(),
  ]);
  const p = await processor();
  await assert.rejects(p.processEvent(db.client, issueEvent('edited')), /Connection reset/);
  assert.equal(db.state.processed, false);
  assert.equal(db.state.error_message, 'Connection reset');
  db.assertComplete();
});

test('notification failures remain best-effort after successful database processing', async () => {
  const db = database([...initial(), ...scenarios[0].steps, completed()]);
  const p = await processor({ notificationFails: true });
  await p.processEvent(db.client, issueEvent('edited'));
  assert.equal(db.state.processed, true);
  assert.equal(db.state.error_message, null);
  assert.equal(p.notifications.length, 1);
  db.assertComplete();
});

const recoveredTaskSteps = () => [
  step('tasks', 'select', { id: 42, synced_from_github: true, created_by: null }),
  step('tasks', 'update'), { ...step('github_integrations', 'update'), values: { task_id: 42 } }, ...assignments(),
  step('activity_log', 'select'), step('activity_log', 'insert'), completed(),
];

for (const failAt of [2, 5, 6, 7]) {
  test(`new-task recovery resumes unfinished writes after failure at step ${failAt}`, async () => {
    const p = await processor();
    const steps = scenarios.find(s => s.name === 'new issue').steps;
    const failed = database([...initial(), ...steps.slice(0, failAt),
      { ...steps[failAt], error: 'transient failure' }, recorded(),
    ]);
    await assert.rejects(p.processEvent(failed.client, issueEvent('opened')), /transient failure/);
    assert.equal(failed.state.processed, false);
    const retry = database([...initial(), ...recoveredTaskSteps()], failed.state);
    await p.processEvent(retry.client, { ...issueEvent('opened'), existingId: 7 });
    assert.equal(retry.state.processed, true);
    assert.ok(retry.calls.some(q => q.table === 'task_assignments' && q.operation === 'insert'));
    assert.ok(retry.calls.some(q => q.table === 'activity_log' && q.operation === 'insert'));
    assert.equal(retry.calls.some(q => q.table === 'tasks' && q.operation === 'upsert'), false);
    failed.assertComplete();
    retry.assertComplete();
  });
}

test('recovery after completion failure reuses an already written creation log', async () => {
  const p = await processor();
  const first = database([...initial(), ...scenarios[3].steps,
    { ...completed(), error: 'completion failed' }, recorded(),
  ]);
  await assert.rejects(p.processEvent(first.client, issueEvent('opened')), /completion failed/);
  const retrySteps = recoveredTaskSteps();
  retrySteps.splice(-3, 2, step('activity_log', 'select', { id: 900 }));
  const retry = database([...initial(), ...retrySteps], first.state);
  await p.processEvent(retry.client, { ...issueEvent('opened'), existingId: 7 });
  assert.equal(retry.state.processed, true);
  assert.equal(retry.calls.some(q => q.table === 'activity_log' && q.operation === 'insert'), false);
  first.assertComplete();
  retry.assertComplete();
});

test('a pending task linked before a failure resumes the integration link without replacing portal assignments', async () => {
  const p = await processor();
  const { steps, event } = scenarios.find(s => s.name === 'pending push bounce-back');
  const first = database([...initial(), ...steps.slice(0, 3),
    { ...steps[3], error: 'integration link failed' }, recorded(),
  ]);
  await assert.rejects(p.processEvent(first.client, event), /integration link failed/);
  const retry = database([...initial(),
    step('tasks', 'select', { id: 42, synced_from_github: true, created_by: 'portal-user' }),
    step('tasks', 'update'), { ...step('github_integrations', 'update'), values: { task_id: 42 } }, completed(),
  ], first.state);
  await p.processEvent(retry.client, { ...event, existingId: 7 });
  assert.equal(retry.state.task_id, 42);
  assert.equal(retry.state.processed, true);
  assert.equal(retry.calls.some(q => q.table === 'task_assignments'), false);
  first.assertComplete();
  retry.assertComplete();
});

// Review blocker on #380: opened/reopened on an existing task must not wipe
// portal assignments (most profiles have no github_username).
for (const [name, action, task, assignees] of [
  ['a pushed portal task opened with GitHub assignees', 'opened', { synced_from_github: true, created_by: 'portal-user' }, [{ login: 'Developer' }]],
  ['a pushed portal task opened with no GitHub assignees', 'opened', { synced_from_github: true, created_by: 'portal-user' }, []],
  ['a portal task reopened with no GitHub assignees', 'reopened', { synced_from_github: false, created_by: 'portal-user' }, []],
  ['an imported task reopened with GitHub assignees', 'reopened', { synced_from_github: true, created_by: null }, [{ login: 'Developer' }]],
  ['an imported task reopened with no GitHub assignees', 'reopened', { synced_from_github: true, created_by: null }, []],
]) {
  test(`${name} keeps its portal assignments and gets no creation log`, async () => {
    const db = database([...initial(), step('tasks', 'select', { id: 42, ...task }), step('tasks', 'update'),
      step('github_integrations', 'update'), completed(),
    ]);
    const p = await processor();
    const event = issueEvent(action);
    event.payload.issue = { ...issue, assignees };
    await p.processEvent(db.client, event);
    assert.equal(db.state.processed, true);
    assert.equal(db.calls.some(q => q.table === 'task_assignments' || q.table === 'profiles'), false);
    assert.equal(db.calls.some(q => q.table === 'activity_log'), false);
    db.assertComplete();
  });
}

test('replaying the opened event of an imported issue with no assignees does not clear assignments', async () => {
  const db = database([...initial(), step('tasks', 'select', { id: 42, synced_from_github: true, created_by: null }),
    step('tasks', 'update'), step('github_integrations', 'update'),
    step('activity_log', 'select', { id: 900 }), completed(),
  ]);
  const p = await processor();
  const event = issueEvent('opened');
  event.payload.issue = { ...issue, assignees: [] };
  await p.processEvent(db.client, { ...event, existingId: 7 });
  assert.equal(db.state.processed, true);
  assert.equal(db.calls.some(q => q.table === 'task_assignments'), false);
  db.assertComplete();
});

test('an event without a repository does not write to the database', async () => {
  const db = database([]);
  const p = await processor();
  const event = issueEvent('opened');
  delete event.payload.repository;
  await p.processEvent(db.client, event);
  assert.equal(db.calls.length, 0);
  db.assertComplete();
});

test('an unlinked repository is ignored without creating tasks', async () => {
  const db = database([step('projects', 'select')]);
  const p = await processor();
  await p.processEvent(db.client, issueEvent('opened'));
  assert.equal(db.calls.length, 1);
  db.assertComplete();
});

test('removing the last assignee clears assignments without a profile lookup', async () => {
  const db = database([...initial(), existingTask(), step('task_assignments', 'delete'), completed()]);
  const p = await processor();
  const event = issueEvent('unassigned');
  event.payload.issue = { ...issue, assignees: [] };
  await p.processEvent(db.client, event);
  assert.equal(db.state.processed, true);
  assert.equal(db.calls.some(q => q.table === 'profiles'), false);
  assert.equal(db.calls.filter(q => q.table === 'task_assignments' && q.operation === 'delete').length, 1);
  db.assertComplete();
});

for (const [action, merged, status] of [['opened', false, 'in_review'], ['closed', true, 'done'], ['closed', false, undefined]]) {
  test(`pull request ${action} merged=${merged} preserves the intended task status`, async () => {
    const db = database([...initial(), existingTask(), step('tasks', 'update'), completed()]);
    const p = await processor();
    const event = prEvent(action);
    event.payload.pull_request.merged = merged;
    await p.processEvent(db.client, event);
    const update = db.calls.find(q => q.table === 'tasks' && q.operation === 'update');
    assert.equal(update.values.status, status);
    assert.equal(update.values.github_pr_number, 20);
    assert.equal(Boolean(update.values.completed_at), status === 'done');
    db.assertComplete();
  });
}

test('a PR without a matching task is processed without inventing a task', async () => {
  const db = database([...initial(), step('tasks', 'select'), completed()]);
  const p = await processor();
  await p.processEvent(db.client, prEvent());
  assert.equal(db.calls.some(q => q.table === 'tasks' && q.operation !== 'select'), false);
  assert.equal(db.state.processed, true);
  db.assertComplete();
});

for (const [name, title, expected] of [
  ['uses the PR title', 'PR title', 'PR title'],
  ['falls back to the PR number when the title is missing', undefined, 'Pull request #20'],
]) {
  test(`a PR notification ${name}`, async () => {
    const db = database([...initial(), step('tasks', 'select'), completed()]);
    const p = await processor();
    const event = prEvent();
    event.payload.pull_request.title = title;
    await p.processEvent(db.client, event);
    const [, , notification] = p.notifications[0];
    assert.equal(notification.taskName, expected);
    db.assertComplete();
  });
}

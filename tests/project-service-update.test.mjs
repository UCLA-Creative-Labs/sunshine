// A project update blocked by RLS returns zero rows, not an error. These tests
// pin that the two update functions report it as a permission problem.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const DENIED = "You don't have permission to edit this project.";
const project = { id: 7, projectName: 'Project' };

// Mirrors PostgREST: single() errors unless exactly one row comes back,
// maybeSingle() returns null for zero rows.
async function service({ rows = [], error = null }) {
  const updates = [];
  const builder = {
    update(values) { updates.push(values); return builder; },
    eq() { return builder; },
    select() { return builder; },
    single: async () => {
      if (error) return { data: null, error };
      if (rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
      return { data: rows[0], error: null };
    },
    maybeSingle: async () => (error ? { data: null, error } : { data: rows[0] ?? null, error: null }),
  };
  const loaded = await loadTypeScript(new URL('../src/lib/supabase/projectService.ts', import.meta.url), {
    './client': { supabase: { from: () => builder } },
    '@/types/project': { Project: undefined },
    '@/lib/github/parseRepo': { parseGithubRepo: () => 'org/repo' },
  });
  return { ...loaded, updates };
}

test('updateProject reports a permission error when RLS blocks the update', async () => {
  const { updateProject } = await service({ rows: [] });
  await assert.rejects(updateProject(7, { projectName: 'New' }), { message: DENIED });
});

test('updateProject returns the updated project', async () => {
  const { updateProject, updates } = await service({ rows: [project] });
  assert.deepEqual(await updateProject(7, { projectName: 'New' }), project);
  assert.deepEqual(updates, [{ projectName: 'New' }]);
});

test('updateProject still surfaces a database error', async () => {
  const { updateProject } = await service({ error: { message: 'database outage' } });
  await assert.rejects(updateProject(7, { projectName: 'New' }), { message: 'database outage' });
});

test('updateProjectSettings reports a permission error when RLS blocks the update', async () => {
  const { updateProjectSettings } = await service({ rows: [] });
  await assert.rejects(updateProjectSettings('7', { figmaUrl: 'https://figma.com/x' }), { message: DENIED });
});

test('updateProjectSettings returns the updated project', async () => {
  const { updateProjectSettings, updates } = await service({ rows: [project] });
  assert.deepEqual(await updateProjectSettings('7', { githubUrl: 'https://github.com/org/repo' }), project);
  assert.equal(updates[0].github_repo, 'org/repo');
});

test('updateProjectSettings still returns null on a database error', async () => {
  const { updateProjectSettings } = await service({ error: { message: 'database outage' } });
  assert.equal(await updateProjectSettings('7', { figmaUrl: null }), null);
});

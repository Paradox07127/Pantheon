import { describe, expect, it } from 'vitest';
import { inputSchemas } from '@pantheon/protocol';
import {
  checkEnvironment,
  environmentSetRequest,
  envRecord,
  envRows,
  type EnvironmentDraft,
} from '@/screens/projects/environment';

const APP = '/Users/me/app';

const draft = (extra: Partial<EnvironmentDraft> = {}): EnvironmentDraft => ({
  roots: [],
  env: [],
  ...extra,
});

describe('env rows and records', () => {
  it('turns a record into rows and back', () => {
    const env = { API_URL: 'http://localhost', TOKEN: 's3cret' };
    const rows = envRows(env);
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ['API_URL', 'http://localhost'],
      ['TOKEN', 's3cret'],
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(envRecord(rows)).toEqual(env);
  });
});

describe('checkEnvironment', () => {
  it('accepts a valid draft', () => {
    const check = checkEnvironment(
      draft({ roots: ['/Users/me/lib'], env: envRows({ _A1: 'x', B: '' }) }),
    );
    expect(check.environment).toEqual({
      roots: ['/Users/me/lib'],
      env: { _A1: 'x', B: '' },
    });
    expect(check.rows).toEqual([null, null]);
    expect(check.roots).toEqual([null]);
  });
});

describe('requests', () => {
  it('replaces the environment at the project revision', () => {
    const req = environmentSetRequest({ id: 'project-a', revision: 7 }, 'app', {
      roots: [APP, '/Users/me/lib'],
      env: {},
    });
    expect(req).toEqual({
      type: 'project.environment.set',
      input: { project_id: 'project-a', name: 'app', roots: [APP, '/Users/me/lib'], env: {} },
      expected_revision: 7,
    });
    expect(inputSchemas['project.environment.set'].safeParse(req.input).success).toBe(true);
  });
});

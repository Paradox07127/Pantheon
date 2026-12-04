import { expect, it } from 'vitest';
import { DomainError } from '@pantheon/domain';
import {
  command,
  inputSchemas,
  querySchemas,
  mainAgentTools,
  sessionTools,
  type CommandType,
} from '@pantheon/protocol';
import { fixture, user } from '../helpers.js';

/** A valid input for each command that control does not handle yet; the task that implements one removes its entry. */
const unimplemented: [CommandType, Record<string, unknown>][] = [];

it('defines a strict input schema for each unimplemented command and the queries', () => {
  for (const [type, input] of unimplemented) {
    expect(Object.hasOwn(inputSchemas, type), type).toBe(true);
    expect(inputSchemas[type].safeParse(input).success, type).toBe(true);
    expect(inputSchemas[type].safeParse({ ...input, extra: 1 }).success, type).toBe(false);
  }
  expect(Object.keys(querySchemas).sort()).toEqual([
    'app.settings',
    'app.signals',
    'backend.list',
    'change_story.diff',
    'change_story.list',
    'connections.status',
    'delivery.handoff.candidates',
    'delivery.read',
    'device.list',
    'device.probe',
    'device.ssh_hosts',
    'extensions.inventory',
    'files.list',
    'files.read',
    'files.search',
    'github.items',
    'github.pr.detail',
    'import.candidates',
    'mcp.app.resource',
    'mcp.status',
    'memory.graph',
    'memory.item',
    'memory.read',
    'memory.recent',
    'memory.session_turns',
    'memory.turn',
    'needs_you.list',
    'permission.rules',
    'personal.key.list',
    'project.baseline.read',
    'project.bots',
    'project.branches',
    'project.brief',
    'project.changes',
    'project.channel',
    'project.collab',
    'project.decisions',
    'project.defaults',
    'project.deliveries',
    'project.delivery_brief',
    'project.delivery_coordinator',
    'project.delivery_dispatches',
    'project.delivery_inbox',
    'project.environment.checks',
    'project.facts.read',
    'project.gates.history',
    'project.head',
    'project.heatmap',
    'project.intro.read',
    'project.landing.find',
    'project.landing.read',
    'project.landings.compare',
    'project.landings.read',
    'project.overlap',
    'project.plan',
    'project.plan.history',
    'project.range_reviews',
    'project.read',
    'project.resident',
    'project.review.metrics',
    'project.review_experiments',
    'project.review_strategy_evidence',
    'project.routines',
    'project.setting_proposals',
    'project.signals',
    'project.status.read',
    'project.timeline',
    'project.trace',
    'project.trace.stats',
    'project.usage.daily',
    'project.usage.read',
    'projects.summary',
    'repo.blame',
    'repo.commit_after',
    'repo.commit_diff',
    'repo.compare',
    'repo.file_history',
    'repo.log',
    'repo.working_diff',
    'review.read',
    'runtime.models',
    'runtime.status',
    'session.activity',
    'session.comments',
    'session.diff',
    'session.gates',
    'session.gates.history',
    'session.importable',
    'session.list',
    'session.mcp_servers',
    'session.preflight',
    'session.reviews',
    'session.search',
    'session.step_diff',
    'session.tasks',
    'session.thread',
    'session.tool_image',
    'session.trace',
    'session.turn_diff',
    'symbols.search',
    'trace.time',
    'workflow.policy',
    'workspace.stale',
  ]);
});

it('rejects a defined but unimplemented command with unsupported_command and keeps no receipt', async () => {
  const f = await fixture();
  try {
    for (const [type, input] of unimplemented) {
      const sent = command(user.id, type, input);
      for (let attempt = 0; attempt < 2; attempt++) {
        let error: unknown;
        try {
          f.control.execute(user, sent);
        } catch (e) {
          error = e;
        }
        expect(error, type).toBeInstanceOf(DomainError);
        expect((error as DomainError).code, type).toBe('unsupported_command');
      }
    }
  } finally {
    await f.close();
  }
});

it('gives a conductor session exactly its tools with strict inputs', () => {
  expect(sessionTools.conductor).toEqual({
    request_review: 'conductor.review',
    report_ready: 'conductor.ready',
    spawn_session: 'conductor.spawn',
    read_state: 'conductor.state',
    message_session: 'conductor.message',
    stop_session: 'conductor.stop',
    read_needs_you: 'conductor.needs_you',
    answer_request: 'conductor.answer',
    propose_setting: 'conductor.propose_setting',
    write_plan: 'conductor.plan_set',
    project_read: 'project.read',
  });
  expect(mainAgentTools).toEqual({
    draw: { draw: 'visual.draw' },
    memory: {
      memory_context: 'memory.context',
      memory_search: 'memory.search',
      memory_related: 'memory.related',
      memory_get: 'memory.get',
      memory_propose: 'memory.propose',
    },
  });
  const cases: [CommandType, Record<string, unknown>, Record<string, unknown>[]][] = [
    [
      'conductor.review' as CommandType,
      { runtimes: ['codex', 'claude'], session_id: 'spawned' },
      [{ runtimes: [] }, { runtimes: ['codex', 'claude', 'gemini'] }, {}],
    ],
    ['conductor.ready' as CommandType, {}, [{ project_id: 'project' }]],
    [
      'conductor.ready' as CommandType,
      { session_id: 'spawned', reason: 'Its review found nothing' },
      [
        { session_id: 'spawned', reason: '' },
        { session_id: 'spawned', reason: 'x'.repeat(501) },
      ],
    ],
    [
      'conductor.spawn' as CommandType,
      { runtime: 'codex', input: 'Write the docs', model: 'model', effort: 'high' },
      [
        { runtime: 'codex', input: '' },
        { runtime: 'codex', input: 'Write the docs', effort: 'huge' },
        { runtime: 'codex' },
        { runtime: 'codex', input: 'Write the docs', permission_mode: 'full_access' },
        { runtime: 'codex', input: 'Write the docs', permission_mode: 'auto' },
        { runtime: 'codex', input: 'Write the docs', permission_mode: 'plan' },
      ],
    ],
    [
      'conductor.spawn' as CommandType,
      { runtime: 'codex', input: 'Write the docs', permission_mode: 'auto_edit' },
      [],
    ],
    [
      'conductor.spawn' as CommandType,
      { runtime: 'codex', input: 'Write the docs', reason: 'The docs lag the flags' },
      [
        { runtime: 'codex', input: 'Write the docs', reason: '' },
        { runtime: 'codex', input: 'Write the docs', reason: 'x'.repeat(501) },
      ],
    ],
    [
      'conductor.spawn' as CommandType,
      {
        runtimes: ['codex', 'claude'],
        input: 'Write the docs',
        acceptance: ['The docs name every flag'],
        owns: ['docs/**'],
      },
      [
        { runtimes: ['codex'], input: 'Write the docs' },
        { runtimes: ['codex', 'claude', 'gemini', 'dsh'], input: 'Write the docs' },
        { runtime: 'codex', input: 'Write the docs', acceptance: [] },
        { runtime: 'codex', input: 'Write the docs', acceptance: Array(13).fill('Done') },
        { runtime: 'codex', input: 'Write the docs', acceptance: ['x'.repeat(501)] },
        { runtime: 'codex', input: 'Write the docs', acceptance: [''] },
        { runtime: 'codex', input: 'Write the docs', owns: [] },
        { runtime: 'codex', input: 'Write the docs', owns: Array(51).fill('src/**') },
      ],
    ],
    ['conductor.state' as CommandType, {}, [{ session_id: 'session' }]],
    [
      'conductor.message' as CommandType,
      { session_id: 'spawned', text: 'Add the tests', mode: 'steer' },
      [
        { session_id: 'spawned', text: '' },
        { session_id: 'spawned', text: 'Add the tests', mode: 'queue' },
        { text: 'Add the tests' },
      ],
    ],
    [
      'conductor.stop' as CommandType,
      { session_id: 'spawned', close: true },
      [{}, { session_id: 'spawned', close: 'yes' }],
    ],
    [
      'conductor.stop' as CommandType,
      { session_id: 'spawned', reason: 'It edits the wrong module' },
      [
        { session_id: 'spawned', reason: '' },
        { session_id: 'spawned', close: true, reason: 'x'.repeat(501) },
      ],
    ],
    ['conductor.needs_you' as CommandType, {}, [{ project_id: 'project' }]],
    [
      'conductor.answer' as CommandType,
      {
        session_id: 'spawned',
        approval_id: 'approval',
        decision: 'approve',
        answers: { 'Which package manager?': 'pnpm' },
        reason: 'The workspace uses pnpm',
      },
      [
        { session_id: 'spawned', approval_id: 'approval', decision: 'approve' },
        { session_id: 'spawned', approval_id: 'approval', decision: 'approve', reason: '' },
        { session_id: 'spawned', approval_id: 'approval', decision: 'approve', reason: '   ' },
        {
          session_id: 'spawned',
          approval_id: 'approval',
          decision: 'approve',
          reason: 'x'.repeat(501),
        },
        {
          session_id: 'spawned',
          approval_id: 'approval',
          decision: 'approve_session',
          reason: 'For the session',
        },
        { approval_id: 'approval', decision: 'reject', reason: 'Not needed' },
        {
          session_id: 'spawned',
          approval_id: 'approval',
          decision: 'reject',
          reason: 'Not needed',
          source: { kind: 'user_message', session_id: 'spawned' },
        },
        {
          session_id: 'spawned',
          approval_id: 'approval',
          decision: 'reject',
          reason: 'Not needed',
          source: { kind: 'decision', memory_id: 'decision', quote: 'pnpm' },
        },
      ],
    ],
    [
      'conductor.answer' as CommandType,
      {
        session_id: 'spawned',
        approval_id: 'approval',
        decision: 'approve',
        answers: { 'Which package manager?': 'pnpm' },
        reason: 'The user chose pnpm',
        source: { kind: 'user_message', session_id: 'user-session', quote: 'use pnpm' },
      },
      [],
    ],
    [
      'conductor.plan_set' as CommandType,
      {
        milestones: [
          {
            id: 'export',
            title: 'Export ships',
            checks: [{ name: 'Test', argv: ['pnpm', 'test'], timeout_ms: 60000 }],
          },
        ],
        items: [
          {
            id: 'parser',
            title: 'Parse the export format',
            milestone: 'export',
            depends_on: [],
            session_ids: ['session'],
            acceptance: ['It parses the sample'],
            dropped: true,
          },
        ],
      },
      [
        { milestones: Array(9).fill({ id: 'export', title: 'Export ships' }), items: [] },
        { milestones: [], items: Array(41).fill({ id: 'parser', title: 'Parse' }) },
        { milestones: [], items: [{ id: 'parser', title: 'x'.repeat(121) }] },
        { milestones: [], items: [{ id: '', title: 'Parse' }] },
        { milestones: [], items: [{ id: 'parser', title: 'Parse', dropped: false }] },
        { milestones: [], items: [{ id: 'parser', title: 'Parse', accepted: { at: 'now' } }] },
        { milestones: [], items: [{ id: 'parser', title: 'Parse', named_at: {} }] },
        {
          milestones: [{ id: 'export', title: 'Export ships', require_user_accept: true }],
          items: [],
        },
        {
          milestones: [{ id: 'export', title: 'Export ships', done: { at: 'now', by: 'user' } }],
          items: [],
        },
        {
          milestones: [
            {
              id: 'export',
              title: 'Export ships',
              checks: Array(9).fill({ name: 'Test', argv: ['pnpm', 'test'] }),
            },
          ],
          items: [],
        },
        {
          milestones: [
            { id: 'export', title: 'Export ships', checks: [{ name: 'Test', argv: [] }] },
          ],
          items: [],
        },
        { items: [] },
      ],
    ],
    [
      'conductor.spawn' as CommandType,
      { runtime: 'codex', input: 'Write the docs', plan_item: 'docs' },
      [{ runtime: 'codex', input: 'Write the docs', plan_item: '' }],
    ],
    [
      'conductor.spawn' as CommandType,
      { runtime: 'codex', input: 'Write the docs', branch: 'bot/shipper/docs' },
      [
        { runtime: 'codex', input: 'Write the docs', branch: '' },
        { runtime: 'codex', input: 'Write the docs', branch: '--orphan' },
        { runtime: 'codex', input: 'Write the docs', branch: 'x'.repeat(256) },
      ],
    ],
    [
      'bot.create' as CommandType,
      {
        project_id: 'project',
        template: 'delivery',
        name: 'Shipper',
        function: 'Lands the deliveries it owns.',
        instructions: 'Keep the changelog current.',
        capabilities: ['read', 'dispatch'],
        subscriptions: ['deliveries'],
        wake: { max_turns_per_day: 6, min_interval_seconds: 60 },
        runtime: 'codex',
        model: 'model',
      },
      [
        { project_id: 'project', name: 'Shipper' },
        { project_id: 'project', template: 'reviewer', name: 'Shipper' },
        { project_id: 'project', template: 'blank', name: '  ' },
        { project_id: 'project', template: 'blank', name: 'Shipper', capabilities: ['merge'] },
        { project_id: 'project', template: 'blank', name: 'Shipper', subscriptions: ['github'] },
        {
          project_id: 'project',
          template: 'blank',
          name: 'Shipper',
          instructions: 'x'.repeat(4001),
        },
        {
          project_id: 'project',
          template: 'blank',
          name: 'Shipper',
          wake: { max_turns_per_day: 13, min_interval_seconds: 60 },
        },
      ],
    ],
    [
      'bot.update' as CommandType,
      { project_id: 'project', bot_id: 'bot', function: null, instructions: null, wake: null },
      [
        { project_id: 'project' },
        { project_id: 'project', bot_id: 'bot', name: null },
        { project_id: 'project', bot_id: 'bot', default: true },
      ],
    ],
    ['bot.remove' as CommandType, { project_id: 'project', bot_id: 'bot' }, [{ bot_id: 'bot' }]],
    [
      'bot.tell_user' as CommandType,
      { project_id: 'project', text: 'The gate fails on main' },
      [
        { project_id: 'project', text: '  ' },
        { project_id: 'project', text: 'x'.repeat(2001) },
      ],
    ],
    [
      'bot.follow_up' as CommandType,
      { project_id: 'project', after_minutes: 5, note: 'Check the gate', delivery_id: 'delivery' },
      [
        { project_id: 'project', after_minutes: 4, note: 'Check the gate' },
        { project_id: 'project', after_minutes: 5.5, note: 'Check the gate' },
        { project_id: 'project', after_minutes: 5, note: 'x'.repeat(501) },
        { project_id: 'project', after_minutes: 5 },
      ],
    ],
    [
      'bot.follow_up.cancel' as CommandType,
      { project_id: 'project', id: 'timer' },
      [{ project_id: 'project' }],
    ],
    [
      'project.plan.milestone.require' as CommandType,
      { project_id: 'project', milestone_id: 'export', required: true },
      [
        { project_id: 'project', milestone_id: 'export' },
        { project_id: 'project', milestone_id: 'export', required: 'yes' },
      ],
    ],
    [
      'project.plan.milestone.accept' as CommandType,
      { project_id: 'project', milestone_id: 'export' },
      [{ project_id: 'project' }],
    ],
    [
      'project.plan.milestone.recheck' as CommandType,
      { project_id: 'project', milestone_id: 'export' },
      [{ project_id: 'project' }],
    ],
  ];
  for (const [type, valid, invalid] of cases) {
    expect(Object.hasOwn(inputSchemas, type), type).toBe(true);
    expect(inputSchemas[type].safeParse(valid).success, type).toBe(true);
    expect(inputSchemas[type].safeParse({ ...valid, extra: 1 }).success, type).toBe(false);
    for (const input of invalid)
      expect(inputSchemas[type].safeParse(input).success, JSON.stringify(input)).toBe(false);
  }
  expect(
    inputSchemas['session.create'].safeParse({
      project_id: 'project',
      input: 'Ship the export',
      purpose: 'conductor',
    }).success,
  ).toBe(true);
});

it('validates repository refs and project-relative paths at the query boundary', () => {
  const input = { project_id: 'project' };
  expect(querySchemas['repo.log'].parse(input)).toEqual({ ...input, limit: 200, skip: 0 });
  expect(querySchemas['repo.log'].safeParse({ ...input, ref: '--all' }).success).toBe(false);
  for (const method of ['repo.commit_diff', 'repo.commit_after'] as const)
    expect(querySchemas[method].safeParse({ ...input, sha: '--all' }).success).toBe(false);
  for (const field of ['base', 'head'])
    expect(
      querySchemas['repo.compare'].safeParse({
        ...input,
        base: 'main',
        head: 'HEAD',
        [field]: '--all',
      }).success,
    ).toBe(false);
  expect(querySchemas['repo.blame'].safeParse({ ...input, path: 'a', ref: '--all' }).success).toBe(
    false,
  );
  for (const method of ['repo.file_history', 'repo.blame'] as const) {
    for (const path of ['/outside', 'dir/../../outside', 'dir/../file'])
      expect(querySchemas[method].safeParse({ ...input, path }).success).toBe(false);
    expect(querySchemas[method].safeParse({ ...input, path: '-release..notes' }).success).toBe(
      true,
    );
  }
});

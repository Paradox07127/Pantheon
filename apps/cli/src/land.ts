import type { Landing } from '@pantheon/domain';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import {
  currentBranch,
  poll,
  projectRoot,
  quote,
  readDelivery,
  readHealth,
  sendCommand,
  sharedRef,
  STATUS_MS,
  stopForRestart,
  usageError,
  type Daemon,
} from './review.js';
import { daemonRequest } from './mcp.js';

export const landUsage =
  'land [BRANCH | --delivery ID] [--message TEXT] [--allow-gate-change] [--cancel]';

const gateState = (gate: NonNullable<Landing['gate_results']>[number]) =>
  gate.state ?? (gate.exit_code === 0 ? 'passed' : 'failed');

const findGate = (projectId: string) =>
  `Find gate commands: pantheon command --json '${JSON.stringify(
    command(USER_PRINCIPAL_ID, 'project.baseline.start', { project_id: projectId }),
  )}'`;

const allowGateChange = (
  what: string,
  branch: string,
  message: string | undefined,
  deliveryId?: string,
) =>
  `Land with ${what}: pantheon land ${deliveryId ? `--delivery ${quote(deliveryId)}` : quote(branch)}${
    message === undefined ? '' : ` --message=${quote(message)}`
  } --allow-gate-change`;

const cancel = async (daemon: Daemon, root: string, branch: string) => {
  const url = new URL('/v1/project.landing.find', daemon.url);
  url.searchParams.set('root', root);
  url.searchParams.set('branch', branch);
  const found = await daemonRequest<Landing & { error?: string }>(daemon.url, url, {
    token: daemon.token,
    timeout: 5000,
  });
  const body = found.body;
  if (!found.ok) {
    console.error(
      body.error === 'not_found'
        ? `No landing of ${branch} is queued or running at ${root}`
        : JSON.stringify(body, null, 2),
    );
    return 1;
  }
  const landing = body;
  const sent = await sendCommand(
    daemon,
    'project.landing.cancel',
    { landing_id: landing.id },
    5000,
  );
  if (!sent.ok) {
    console.error(JSON.stringify(sent.body, null, 2));
    return 1;
  }
  console.log(`cancelled ${landing.id}`);
  return 0;
};

export const land = async (
  connect: () => Daemon | Promise<Daemon>,
  positionals: string[],
  values: { message?: string; 'allow-gate-change'?: boolean; cancel?: boolean; delivery?: string },
) => {
  if (
    positionals.length > 1 ||
    (values.delivery !== undefined && (!values.delivery || positionals.length || values.cancel))
  )
    usageError(`Usage: pantheon ${landUsage}`);
  const branchRef = values.delivery
    ? undefined
    : positionals[0]
      ? sharedRef(positionals[0])
      : (currentBranch() ?? usageError('HEAD is detached; name the branch to land.'));
  const localRoot = branchRef === undefined ? undefined : projectRoot();
  const daemon = await connect();
  const delivery = values.delivery ? await readDelivery(daemon, values.delivery) : undefined;
  if (delivery && (!delivery.can_land || !delivery.head_sha || !delivery.target_sha)) {
    console.error(`Delivery ${values.delivery}: ${delivery.reason ?? delivery.stage}`);
    return 1;
  }
  const branch = delivery?.delivery.branch ?? branchRef!;
  const root = delivery?.delivery.root ?? localRoot!;
  if (values.cancel) return cancel(daemon, root, branch);
  const sent = await sendCommand(
    daemon,
    'project.land',
    {
      root,
      branch,
      ...(delivery && {
        delivery_id: delivery.delivery.id,
        expected_head: delivery.head_sha,
        expected_target: delivery.target_sha,
        expected_contract_version: delivery.delivery.contract?.version ?? 0,
      }),
      ...(values.message === undefined ? {} : { message: values.message }),
      ...(values['allow-gate-change'] ? { allow_gate_change: true } : {}),
    },
    5000,
  );
  if (!sent.ok) {
    console.error(JSON.stringify(sent.body, null, 2));
    const refusal = sent.body as { error?: string; details?: { project_id: string } };
    if (refusal.error === 'no_gate_commands') console.error(findGate(refusal.details!.project_id));
    return 1;
  }
  const started = sent.body.receipt as Landing;
  console.error(`Landing ${started.id} ${started.state}`);
  const ended = (value: Landing) => ['landed', 'no_changes', 'blocked'].includes(value.state);
  let state = started.state,
    gates = 0,
    healthAt = -Infinity;
  const result = await poll<Landing>(
    daemon,
    'project.landing.read',
    'landing_id',
    started.id,
    ended,
    async (value) => {
      if (!ended(value) && Date.now() - healthAt >= STATUS_MS) {
        healthAt = Date.now();
        stopForRestart(await readHealth(daemon.url));
      }
      if (value.state !== state) console.error(`Landing ${value.state}`);
      state = value.state;
      const results = value.gate_results ?? [];
      for (const [index, gate] of results.slice(gates).entries())
        console.error(
          `gate ${gates + index + 1} ${gate.name} ${gateState(gate)} ${(gate.duration_ms / 1000).toFixed(1)}s`,
        );
      gates = results.length;
    },
  );
  if (result.state === 'landed') {
    console.log(
      `landed ${result.branch} onto ${result.target_branch} ${result.from_sha?.slice(0, 8)}..${result.to_sha?.slice(0, 8)}`,
    );
    return 0;
  }
  if (result.state === 'no_changes') {
    console.log(`no changes: ${result.branch} is already in ${result.target_branch}`);
    return 0;
  }
  console.log(`blocked: ${result.reason}`);
  if (result.reason === 'no_gate_commands') console.log(findGate(result.project_id));
  for (const gate of result.gate_results ?? [])
    if (gateState(gate) === 'failed') console.log(`gate ${gate.name} failed:\n${gate.output}`);
  if (result.conflicts?.length) console.log(`conflicts:\n${result.conflicts.join('\n')}`);
  if (result.reason === 'gate_files_changed')
    console.log(allowGateChange('the gate files changed', branch, values.message, values.delivery));
  if (result.reason?.startsWith('tests_dropped:'))
    console.log(allowGateChange('changed test counts', branch, values.message, values.delivery));
  return 1;
};

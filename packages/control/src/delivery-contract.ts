import {
  requireThat,
  type Delivery,
  type DeliveryContract,
  type Principal,
} from '@pantheon/domain';
import { inputSchemas, type Command } from '@pantheon/protocol';
import { liveProject, revision, type ControlContext, type Handlers } from './context.js';
import { takeOverDelivery, userOrBot } from './bots.js';

export function deliveryContractVersion(delivery: Delivery): number {
  return delivery.contract?.version ?? 0;
}

export function requireDeliveryContract(delivery: Delivery): number {
  requireThat(
    !delivery.contract || delivery.contract.accepted,
    'delivery_contract_unaccepted',
    'Accept the current delivery contract before continuing.',
  );
  return deliveryContractVersion(delivery);
}

export function deliveryContractView(ctx: ControlContext, delivery: Delivery) {
  if (!delivery.contract) return { delivery };
  const history = ctx.store
    .statement(
      'SELECT data FROM delivery_contract_versions WHERE delivery_id=? ORDER BY version DESC',
    )
    .all(delivery.id);
  return {
    delivery,
    contract_history: [
      delivery.contract,
      ...history.map((row) => JSON.parse(row.data as string) as DeliveryContract),
    ],
  };
}

function editable(ctx: ControlContext, p: Principal, command: Command, id: string) {
  const delivery = ctx.store.must<Delivery>('deliveries', id);
  userOrBot(ctx, p, delivery.project_id, 'delivery', delivery);
  const project = liveProject(ctx, p, delivery.project_id, command.type);
  requireThat(
    project.roots.includes(delivery.root),
    'scope_violation',
    'Delivery root has been removed',
  );
  revision(ctx, command, delivery);
  const landing = ctx.store
    .statement(
      "SELECT 1 FROM landings WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=? AND data->>'$.state' IN ('queued','running','landed') LIMIT 1",
    )
    .get(delivery.id, delivery.project_id);
  requireThat(
    !landing,
    'invalid_state',
    'The delivery contract is locked while landing or after it has landed.',
  );
  return delivery;
}

function save(ctx: ControlContext, next: Delivery, command: Command, kind: string) {
  const delivery = ctx.store.update('deliveries', next, next.revision);
  ctx.store.event(
    kind,
    delivery,
    delivery.project_id,
    { delivery_id: delivery.id, contract: delivery.contract },
    command.command_id,
  );
  return delivery;
}

export const deliveryContractHandlers: Handlers = {
  'delivery.contract.update': (ctx, p, cmd) => {
    const input = inputSchemas['delivery.contract.update'].parse(cmd.input);
    const delivery = editable(ctx, p, cmd, input.delivery_id);
    const { focus: existingFocus, ...base } = delivery;
    const focus = input.focus === undefined ? existingFocus : (input.focus ?? undefined);
    const previous = delivery.contract;
    if (
      previous?.focus === focus &&
      previous?.criteria.length === input.criteria.length &&
      previous.criteria.every((line, index) => line === input.criteria[index])
    )
      return delivery;
    const contract: DeliveryContract = {
      version: deliveryContractVersion(delivery) + 1,
      criteria: input.criteria,
      ...(focus && { focus }),
      revised_at: ctx.store.now(),
    };
    if (previous)
      ctx.store
        .statement(
          'INSERT INTO delivery_contract_versions(delivery_id, version, data) VALUES (?, ?, ?)',
        )
        .run(delivery.id, previous.version, JSON.stringify(previous));
    return save(
      ctx,
      { ...base, ...(focus && { focus }), contract },
      cmd,
      'delivery.contract.updated',
    );
  },
  'delivery.contract.accept': (ctx, p, cmd) => {
    const input = inputSchemas['delivery.contract.accept'].parse(cmd.input);
    const delivery = editable(ctx, p, cmd, input.delivery_id);
    const contract = delivery.contract;
    requireThat(
      contract?.version === input.version,
      'revision_conflict',
      'Refresh the delivery and accept its current contract version.',
    );
    if (contract.accepted) return delivery;
    const saved = save(
      ctx,
      { ...delivery, contract: { ...contract, accepted: { by: p.id, at: ctx.store.now() } } },
      cmd,
      'delivery.contract.accepted',
    );
    takeOverDelivery(ctx, p, saved.id, cmd.command_id);
    return ctx.store.must<Delivery>('deliveries', saved.id);
  },
};

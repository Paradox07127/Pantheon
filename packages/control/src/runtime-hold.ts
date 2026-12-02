import type { ControlContext } from './context.js';

export const checking = new WeakMap<ControlContext, Map<string, Promise<void>>>();

export function isRuntimeHeld(ctx: ControlContext, runtime: string): boolean {
  return (
    ctx.runtimeStatus.get(runtime)?.connection?.connected === false ||
    checking.get(ctx)?.has(runtime) === true
  );
}

const holders = new Map<string, number>();

export function holdRootFlag(name: string): () => void {
  const root = document.documentElement;
  holders.set(name, (holders.get(name) ?? 0) + 1);
  root.setAttribute(`data-${name}`, '');
  return () => {
    const left = holders.get(name)! - 1;
    holders.set(name, left);
    if (left === 0) root.removeAttribute(`data-${name}`);
  };
}

export function scrimFlag(scrim: HTMLElement | null) {
  if (!scrim) return;
  let release: (() => void) | null = null;
  const sync = () => {
    const open = scrim.hasAttribute('data-open');
    if (open && !release) release = holdRootFlag('scrim-open');
    if (!open && release) {
      release();
      release = null;
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(scrim, { attributeFilter: ['data-open'] });
  return () => {
    observer.disconnect();
    release?.();
  };
}

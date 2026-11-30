import { useEffect, useRef, useState } from 'react';
import type { AppSettings } from '@pantheon/protocol';
import { useBoard } from './board';
import { runCommand } from './commands';
import { failureText, reasonText } from './needs-you';
import { readQuery } from './workbench-sessions';

export type AppSettingsPatch = Partial<Omit<AppSettings, 'attention_delivery' | 'quiet_hours'>> & {
  attention_delivery?: Partial<AppSettings['attention_delivery']>;
  quiet_hours?: AppSettings['quiet_hours'] | null;
};

export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const changed = useBoard((s) => {
    for (let i = s.events.length - 1; i >= 0; i--)
      if (s.events[i]!.kind === 'app.settings_set') return s.events[i]!.sequence;
    return 0;
  });
  const resync = useBoard((s) => s.resync);
  const [failedSaves, setFailedSaves] = useState(0);

  useEffect(() => {
    if (!window.pantheon) {
      setError(reasonText('bridge_unavailable'));
      return;
    }
    void readQuery('app.settings', {}).then((result) => {
      if (result.ok) setSettings(result.value as AppSettings);
      else setError(failureText(result.error));
    });
  }, [changed, resync, failedSaves]);

  const save = async (patch: AppSettingsPatch) => {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    const result = await runCommand('app.settings.set', patch, null);
    sending.current = false;
    setSaving(false);
    setError(result.ok ? null : failureText(result.error));
    const { attention_delivery, quiet_hours, ...rest } = patch;
    if (result.ok)
      setSettings(
        (now) =>
          now && {
            ...now,
            ...rest,
            attention_delivery: { ...now.attention_delivery, ...attention_delivery },
            quiet_hours: quiet_hours === undefined ? now.quiet_hours : (quiet_hours ?? undefined),
          },
      );
    else setFailedSaves((n) => n + 1);
  };

  return { settings, error, saving, save };
}

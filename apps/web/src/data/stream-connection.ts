import { useRef } from 'react';
import { useBoard } from './board';

export function useStreamConnection() {
  const live = useBoard((s) => s.status.state === 'live');
  const connection = useRef({ live, reconnects: 0 });
  if (connection.current.live !== live)
    connection.current = { live, reconnects: connection.current.reconnects + (live ? 1 : 0) };
  return connection.current;
}

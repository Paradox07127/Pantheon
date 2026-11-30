export function deviceTransport(ssh: string): string[] {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
    ssh,
  ];
}

export function sshDeviceLink(ssh: string) {
  return {
    transport: deviceTransport(ssh),
    gitUrl: (path: string) => `${ssh}:${path}`,
    withSocket: (localSocket: string, deviceSocket: string) => ({
      transport: [
        ...deviceTransport(ssh).slice(0, -1),
        '-o',
        'ExitOnForwardFailure=yes',
        '-R',
        `${deviceSocket}:${localSocket}`,
        ssh,
      ],
      socket: deviceSocket,
    }),
  };
}

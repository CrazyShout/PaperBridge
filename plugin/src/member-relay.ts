import { GateError } from '../../shared/model.ts';
import type { Config } from './host.ts';

export function validateRelay(c: Config) {
  const r = c.relay;
  if (!r) throw new GateError('invalid_config');
  const octets = typeof r.host === 'string' ? r.host.split('.') : [];
  if (
    c.oneDrive ||
    c.webDAV ||
    c.groupIds.length !== 1 ||
    // Original private launchers keep the forwarding account outside this object.
    ![
      'host,hostKey,localPort,remotePort,sshPort',
      'host,hostKey,localPort,remotePort,sshPort,sshUser',
    ].includes(Object.keys(r).sort().join(',')) ||
    ('sshUser' in r &&
      (typeof r.sshUser !== 'string' ||
        !/^[a-z_][a-z0-9_-]{0,31}$/.test(r.sshUser) ||
        r.sshUser === 'root')) ||
    octets.length !== 4 ||
    !octets.every((s) => /^(0|[1-9][0-9]{0,2})$/.test(s) && Number(s) < 256) ||
    ['0', '127'].includes(octets[0]) ||
    Number(octets[0]) >= 224 ||
    ![r.sshPort, r.localPort, r.remotePort].every((x) => Number.isInteger(x) && x > 0 && x <= 65535) ||
    r.localPort < 1024 ||
    r.remotePort < 1024 ||
    c.endpoint !== 'http://127.0.0.1:' + r.localPort + '/' ||
    typeof r.hostKey !== 'string' ||
    !/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(r.hostKey)
  )
    throw new GateError('invalid_config');
  return r;
}

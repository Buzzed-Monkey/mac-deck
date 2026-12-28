// Home Wi-Fi access: a separate sshd that only forwards the dashboard port, for the phone's key only.
import fs from 'node:fs';
import path from 'node:path';

export const SSH_PORT = 4748;
export const sshDir = (home) => path.join(home, 'ssh');
const keysFile = (home) => path.join(sshDir(home), 'authorized_keys');

export const wifiOn = (home) => fs.existsSync(keysFile(home));

// The Wi-Fi interface in `networksetup -listallhardwareports`: en0 is often Ethernet on a desktop Mac.
export const wifiDevice = (ports) => /^Hardware Port: Wi-Fi\nDevice: (\S+)$/m.exec(ports)?.[1] ?? null;

// One plain public key, nothing else: options in front of it would widen what it may do.
export function parsePublicKey(text) {
  const m = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(String(text).trim());
  const type = m && Buffer.from(m[2], 'base64');
  if (!m || type.toString('latin1', 4, 4 + m[1].length) !== m[1]) throw new Error('that is not an SSH public key');
  return `${m[1]} ${m[2]}`;
}

export function authorizedKey(publicKey, cidr, port) {
  return `from="${cidr}",restrict,port-forwarding,permitopen="localhost:${port}",permitopen="127.0.0.1:${port}" ${parsePublicKey(publicKey)} mac-deck-phone\n`;
}

export function sshdConfig({ home, address, user, port }) {
  const dir = sshDir(home);
  return `# Mac Deck over home Wi-Fi: key only, no terminal, only the dashboard port. Written by deck.mjs.
Port ${SSH_PORT}
AddressFamily inet
ListenAddress ${address}
HostKey ${dir}/host_key
AuthorizedKeysFile ${dir}/authorized_keys
PidFile none
AllowUsers ${user}
# On Android 7.1 ConnectBot 1.12.1 crashes with ECDH and cannot reconnect with X25519 or ML-KEM.
KexAlgorithms diffie-hellman-group16-sha512
AuthenticationMethods publickey
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitRootLogin no
MaxAuthTries 3
LoginGraceTime 60
AllowTcpForwarding local
PermitOpen localhost:${port} 127.0.0.1:${port}
PermitListen none
AllowStreamLocalForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
GatewayPorts no
PermitTTY no
PermitUserRC no
PermitUserEnvironment no
ForceCommand /usr/bin/false
ClientAliveInterval 15
ClientAliveCountMax 3
`;
}

export function writeWifi({ home, address, cidr, user, port, publicKey }) {
  const key = authorizedKey(publicKey, cidr, port); // throws before anything is written
  const dir = sshDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'sshd_config'), sshdConfig({ home, address, user, port }), { mode: 0o600 });
  fs.writeFileSync(keysFile(home), key, { mode: 0o600 });
  return path.join(dir, 'sshd_config');
}

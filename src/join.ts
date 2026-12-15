import { sq } from "./executor/scripts.ts";

/**
 * The script an admin runs with sudo on a new machine: it creates the
 * service account and authorises the head's SSH key. It is safe to run again.
 */
export function joinScript(sshUser: string, publicKey: string): string {
  return `#!/bin/sh
# slaim: prepare this machine as a worker.
set -eu
account=${sq(sshUser)}
key=${sq(publicKey)}

if [ "$(id -u)" != 0 ]; then
  echo "Run this script as root (with sudo)." >&2
  exit 1
fi
os=$(uname -s)

if ! id "$account" > /dev/null 2>&1; then
  if [ "$os" = Darwin ]; then
    sysadminctl -addUser "$account" -fullName "slaim service account" -shell /bin/sh \\
      -home "/Users/$account" -password "$(head -c 24 /dev/urandom | base64)"
    createhomedir -c -u "$account" > /dev/null
    dscl . -create "/Users/$account" IsHidden 1
  elif command -v useradd > /dev/null 2>&1; then
    useradd --create-home --shell /bin/sh "$account"
    # No password, but not locked: sshd without PAM refuses locked accounts.
    usermod -p '*' "$account"
  else
    adduser -D -s /bin/sh "$account"
  fi
fi

home=$(eval echo "~$account")
mkdir -p "$home/.ssh"
touch "$home/.ssh/authorized_keys"
grep -qxF "$key" "$home/.ssh/authorized_keys" || echo "$key" >> "$home/.ssh/authorized_keys"
chmod 700 "$home/.ssh"
chmod 600 "$home/.ssh/authorized_keys"
chown -R "$account" "$home/.ssh"

echo "Account '$account' is ready for slaim."
if [ "$os" = Darwin ]; then
  # If Remote Login is limited to some users, let the account in.
  dseditgroup -o edit -a "$account" -t user com.apple.access_ssh 2> /dev/null || true
  echo "Reminder: turn on Remote Login (System Settings > General > Sharing > Remote Login,"
  echo "or: sudo systemsetup -setremotelogin on) and allow the '$account' user."
fi
echo "Now register this machine on the slaim admin page."
`;
}

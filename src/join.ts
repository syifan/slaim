import { createHash, randomInt } from "node:crypto";
import { sq } from "./executor/scripts.ts";

/**
 * An ed25519 host key as `ssh-keygen` writes it, without the comment. The
 * first letter after the fixed part also holds the end of the key's length,
 * hence A to P: ssh skips a key of another length.
 */
export const HOST_KEY = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/;

/** A host key's fingerprint as `ssh-keygen -l` shows it. */
export const fingerprint = (hostKey: string): string =>
  `SHA256:${createHash("sha256").update(Buffer.from(hostKey.split(" ")[1]!, "base64")).digest("base64").replace(/=+$/, "")}`;

/** What a machine that asks to join says of itself. Anybody may ask, so none of it is known to be true. */
export interface AskedToJoin {
  name: string;
  host: string;
  port: number | null;
  hostKey: string;
}

export interface JoinRequest extends AskedToJoin {
  code: string;
  expiresAt: number;
  /** `checking`: an admin approved, and the machine is being probed. The last three are final. */
  state: "waiting" | "checking" | "joined" | "failed" | "refused";
  /** How it ended, for the person at the machine and for the admin; null until then. */
  outcome: string | null;
  /**
   * Why it failed, for admins only: what ssh says can tell that the machine
   * is registered, and as what. Null unless it failed.
   */
  reason: string | null;
}

/** A request as an admin sees it before answering. */
export interface JoinRequestView extends Pick<JoinRequest, "name" | "state" | "outcome" | "reason"> {
  /** `host:port`. */
  address: string;
  fingerprint: string;
  /** A machine of this name is registered at this address: to approve means to trust this host key in place of the known one. */
  registered: boolean;
  /** Why it cannot be approved as things are, or null. */
  conflict: string | null;
}

/** Letters and digits without those easily taken for one another: 0 and O, and 1, I and L. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const VALID_MS = 60 * 60_000;
/** Beyond this the oldest go: whoever floods the head with requests must not keep others from asking for long. */
export const MAX_REQUESTS = 1000;

/**
 * The machines that ask to join, by the code in their link. They are kept in
 * memory only: after a restart of the head the command is run again. A code
 * allows nothing but to read how its request ended.
 */
export class JoinRequests {
  private requests = new Map<string, JoinRequest>();

  add(asked: AskedToJoin): JoinRequest {
    for (const r of this.requests.values()) {
      if (r.state === "checking") continue;
      if (r.expiresAt > Date.now() && this.requests.size < MAX_REQUESTS) break; // oldest first
      this.requests.delete(r.code);
    }
    const four = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const request: JoinRequest = { ...asked, code: `${four()}-${four()}`, expiresAt: Date.now() + VALID_MS, state: "waiting", outcome: null, reason: null };
    this.requests.set(request.code, request);
    return request;
  }

  /** The request with this code, in any case and with or without the dash, unless it has expired. */
  get(code: string): JoinRequest | undefined {
    const r = this.requests.get(code.toUpperCase().replaceAll("-", "").replace(/^.{4}/, "$&-"));
    return r && (r.expiresAt > Date.now() || r.state === "checking") ? r : undefined;
  }
}

/**
 * The script that is run with sudo on a new machine: it creates the service
 * account and authorises the head's SSH key. Then it asks the head to let
 * the machine join (`POST /api/join`), shows the link where an admin
 * approves, and waits for the outcome. It is safe to run again.
 */
export function joinScript(publicUrl: string, sshUser: string, publicKey: string): string {
  return `#!/bin/sh
# slaim: prepare this machine as a worker and ask the head to let it join.
# Arguments: [--name NAME] [--address HOST[:PORT]], or --account-only not to ask.
set -eu
head=${sq(publicUrl)}
account=${sq(sshUser)}
key=${sq(publicKey)}
host_key=/etc/ssh/ssh_host_ed25519_key.pub

usage() {
  echo "The arguments are: [--name NAME] [--address HOST[:PORT]], or --account-only" >&2
  exit 2
}
account_only=
name=$(uname -n)
name=\${name%%.*}
address=
while [ $# -gt 0 ]; do
  option=$1
  shift
  case $option in
    --account-only) account_only=yes; continue ;;
    --name | --address) [ $# -gt 0 ] || usage ;;
    *) usage ;;
  esac
  if [ "$option" = --name ]; then name=$1; else address=$1; fi
  shift
done

if [ "$(id -u)" != 0 ]; then
  echo "Run this script as root (with sudo)." >&2
  exit 1
fi
os=$(uname -s)
if [ "$os" = Darwin ]; then
  ssh_server="Remote Login (System Settings > General > Sharing > Remote Login, or: sudo systemsetup -setremotelogin on)"
else
  ssh_server="the SSH server (sudo systemctl enable --now sshd, or ssh on Debian and Ubuntu)"
fi

if [ -z "$account_only" ]; then
  # Some systems, macOS among them, make the host keys at the first connection.
  [ -f "$host_key" ] || ssh-keyscan -T 5 localhost > /dev/null 2>&1 || true
  if [ ! -f "$host_key" ]; then
    echo "This machine has no SSH host key ($host_key): turn on $ssh_server, then run the same command again." >&2
    exit 1
  fi
fi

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
fi
if [ -n "$account_only" ]; then
  if [ "$os" = Darwin ]; then
    echo "Reminder: turn on $ssh_server"
    echo "and allow the '$account' user."
  fi
  echo "Now register this machine on the slaim admin page."
  exit 0
fi

if [ -z "$address" ]; then
  # The Tailscale address if there is one: the head reaches it on any network.
  address=$(uname -n)
  for tailscale in tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
    if ip=$(TAILSCALE_BE_CLI=1 "$tailscale" ip -4 2> /dev/null) && [ -n "$ip" ]; then
      address=$ip
      break
    fi
  done
fi

# Sets "answer" to what the head says and "status" to the HTTP status; fails if there was no answer.
ask() {
  answer=$(curl -sS --max-time 20 -w '\\n%{http_code}' "$@") || return 1
  status=$(printf '%s\\n' "$answer" | tail -n 1)
  answer=$(printf '%s\\n' "$answer" | sed '$d')
}
ask --data-urlencode "name=$name" --data-urlencode "address=$address" \\
  --data-urlencode "hostKey=$(cut -d ' ' -f 1,2 "$host_key")" "$head/api/join" || status=
case $status in
  201) code=$answer ;;
  4*)
    printf '%s\\n' "$answer" >&2
    exit 1
    ;;
  *) # none, or one from a proxy in front of the head
    echo "The head at $head did not answer\${status:+ (HTTP status $status)}. Run the same command again later." >&2
    exit 1
    ;;
esac
echo
echo "To add this machine as $name at $address, open this link and log in as an admin:"
echo
echo "  $head/join/$code"
echo
echo "The machine's SSH host key is $(ssh-keygen -l -f "$host_key" | cut -d ' ' -f 2)"
echo "Waiting for the answer. You may stop this with Ctrl-C: the link works for an hour all the same."

# An hour, as long as the link works. The head may be away for a while meanwhile.
end=$(($(date +%s) + 3600))
while [ "$(date +%s)" -lt "$end" ]; do
  sleep 3
  ask "$head/api/join/$code" 2> /dev/null || continue
  case $status in
    200)
      printf '%s\\n' "$answer"
      exit 0
      ;;
    403 | 404)
      printf '%s\\n' "$answer" >&2
      exit 1
      ;;
    422)
      printf '%s\\n' "$answer" >&2
      echo "An admin can read the reason on the page behind the link." >&2
      echo "Is $ssh_server on, and may '$account' log in? If the head should reach this machine at another address, end the command with: sudo sh -s -- --address HOST[:PORT]" >&2
      echo "Then run the command again for a new link." >&2
      exit 1
      ;;
  esac
done
echo "The link has expired. Run the same command again for a new one." >&2
exit 1
`;
}

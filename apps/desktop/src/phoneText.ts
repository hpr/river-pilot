/**
 * What Settings → Phones says, worked out apart from the components that
 * show it, so each wording is one function and its tests read it directly.
 */
import type {
  ConnectionsConfig,
  HostedRelays,
  LookupSetting,
  PairedPhone,
  PhoneAddress,
  PhonePlatform,
  PhoneStatus,
  ShownConnections,
} from './types';

export const PLATFORMS: Record<PhonePlatform, string> = {
  ios: 'iPhone',
  android: 'Android',
  other: 'Phone',
};

/** The label a phone's own report of its address always carries, wherever it shows. */
export const REPORTED = 'reported by the phone';

/** "iPhone 17 Pro · iOS 27.1 · River Pilot 1.4", as the phone reported it; "Older River Pilot app" when it sent none. */
export function deviceType(phone: Pick<PairedPhone, 'platform' | 'model' | 'os' | 'appVersion'>) {
  if (!phone.model && !phone.os && !phone.appVersion) return 'Older River Pilot app';
  return [
    phone.model || PLATFORMS[phone.platform] || 'Phone',
    phone.os,
    phone.appVersion && `River Pilot ${phone.appVersion}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * How a phone's live or latest connection came. A phone paired before this
 * update has no path written yet; one seen since then came over `wss://`,
 * the only path there was.
 */
export function connectionKind(phone: Pick<PairedPhone, 'path' | 'lastSeenAt'>) {
  switch (phone.path) {
    case 'direct':
      return 'Iroh, direct';
    case 'relayed':
      return 'Iroh, relayed';
    case 'wss':
      return 'Older app (wss://)';
    default:
      return phone.lastSeenAt ? 'Older app (wss://)' : 'Not connected since pairing';
  }
}

/** What network an address this computer saw a phone at is on, as the daemon classed it. */
export const NETWORKS: Record<PhoneAddress['kind'], string> = {
  magicDns: 'Tailscale',
  tailscale: 'Tailscale',
  vpn: 'VPN',
  lan: 'local network',
  public: 'internet',
};

/** A time as the list shows it: the date, and the time of day. */
export function moment(at: string) {
  const parsed = new Date(at);
  return Number.isNaN(parsed.getTime())
    ? at
    : parsed.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
}

/** A date as the list shows it. */
export function day(at: string) {
  const parsed = new Date(at);
  return Number.isNaN(parsed.getTime())
    ? at
    : parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "Connected now" while connected; otherwise when its last connection closed. */
export function lastActive(phone: Pick<PairedPhone, 'connected' | 'lastActiveAt' | 'lastSeenAt'>) {
  if (phone.connected) return 'Connected now';
  const at = phone.lastActiveAt ?? phone.lastSeenAt;
  return at ? moment(at) : 'Not since pairing';
}

/** A relay's host, from its URL, as the list and the status say it. */
export function relayHost(url: string) {
  try {
    return new URL(url).hostname.replace(/\.$/, '') || url;
  } catch {
    return url;
  }
}

/** River Pilot's relays, as the daemon says: none in most builds, or from an older daemon. */
type Hosted = HostedRelays | null | undefined;
type Relays = ShownConnections['relays'];

export const isHosted = (url: string, hosted: Hosted) =>
  !!hosted?.relays.some((relay) => sameUrl(relay, url));

/** Whether `relays` are River Pilot's, or a list of the user's own with any of them in it. */
export const anyHosted = (relays: Relays, hosted: Hosted) =>
  relays === 'hosted' || (Array.isArray(relays) && relays.some((url) => isHosted(url, hosted)));

const WITHOUT: Record<NonNullable<HostedRelays['without']>, string> = {
  devices: 'it has more phones and linked computers than River Pilot’s relays allow (20).',
  team: 'team sharing is on, and teammates can’t connect through River Pilot’s relays yet.',
  down: 'River Pilot’s relays stopped answering. It tries them again after the next River Pilot update or a restart of this computer.',
  unregistered: 'it hasn’t been able to register with River Pilot’s relays yet. It keeps trying.',
};

/** What this computer uses for now instead of River Pilot's relays, and why, if it does. */
export function withoutHosted(relays: Relays, hosted: Hosted) {
  // A newer daemon may have a reason this window does not know.
  const why = hosted?.without && WITHOUT[hosted.without];
  if (!why || !anyHosted(relays, hosted)) return undefined;
  const listed = Array.isArray(relays) ? relays : [];
  const own = listed.filter((url) => !isHosted(url, hosted)).map(relayHost);
  const used = own.length ? new Intl.ListFormat('en').format(own) : 'the public relays';
  return `This computer uses ${used} for now, because ${why}`;
}

/**
 * The user's own relays from what they typed: one or more https URLs,
 * separated by spaces or commas, none twice. An error says what to fix.
 */
export function parseRelays(text: string): { urls: string[] } | { error: string } {
  const words = text.split(/[\s,]+/).filter(Boolean);
  if (!words.length) return { error: 'Enter your relay’s https URL.' };
  const urls: string[] = [];
  for (const word of words) {
    const checked = httpsUrl(word, 'relay');
    if ('error' in checked) return checked;
    if (urls.some((url) => sameUrl(url, checked.url))) return { error: `${word} is listed twice.` };
    urls.push(checked.url);
  }
  return { urls };
}

/** An https URL with a host, or why `text` is not one. */
export function httpsUrl(text: string, what: string): { url: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: `${text} isn’t a URL. Enter the ${what}’s address, starting https://.` };
  }
  if (url.protocol !== 'https:' || !url.hostname)
    return { error: `The ${what} must be an https URL, such as https://${what}.example.com.` };
  return { url: text };
}

/** Whether two relay or lookup URLs name the same place, as the daemon writes them back. */
export function sameUrl(a: string, b: string) {
  const normal = (url: string) => {
    try {
      return new URL(url).href.replace(/\/$/, '');
    } catch {
      return url;
    }
  };
  return normal(a) === normal(b);
}

/**
 * Whether router port mapping is on when `connections.portMapping` is
 * absent: off by default on fresh installs and migrated installs alike, as
 * explicit opt-in (`portMapping = true`).
 */
export const DEFAULT_PORT_MAPPING: boolean = false;

/** Effective `portMapping` preference, resolving absent to the default. */
function portMappingWanted(connections: ShownConnections) {
  return connections.portMapping ?? DEFAULT_PORT_MAPPING;
}

/**
 * Whether the endpoint asks the router to forward its port: only ever with
 * every network interface, and off by default until turned on.
 */
export function portMapped(connections: ShownConnections) {
  return connections.listen === 'all' && portMappingWanted(connections);
}

/** The lookup service in effect: the one set, or the default that goes with the relays. */
export function lookupInEffect(connections: ShownConnections, hosted?: Hosted): LookupSetting {
  const { lookup, relays } = connections;
  return lookup ?? (relays === 'public' || anyHosted(relays, hosted) ? 'public' : 'none');
}

/**
 * Whether the daemon applies `shown`: the settings the user set, with edits
 * not yet saved, against those the daemon reports it runs with. A port left
 * to the first start matches the one it picked.
 */
export function applied(
  shown: ShownConnections,
  running: ConnectionsConfig | null | undefined,
  hosted?: Hosted,
) {
  if (!running) return !shown.phones;
  const same = (a: string | string[], b: string | string[]) =>
    Array.isArray(a) && Array.isArray(b)
      ? a.length === b.length && a.every((url, index) => sameUrl(url, b[index]))
      : a === b;
  const lookup = (connections: ShownConnections) => {
    const effect = lookupInEffect(connections, hosted);
    return effect === 'public' || effect === 'none' ? effect : [effect];
  };
  return (
    shown.phones === running.phones &&
    same(shown.relays, hosted?.chosen ? 'hosted' : running.relays) &&
    same(lookup(shown), lookup(running)) &&
    same(shown.listen, running.listen) &&
    portMappingWanted(shown) === portMappingWanted(running) &&
    (shown.port === 0 || shown.port === running.port)
  );
}

/**
 * The status line: whether phones can reach this computer now, and from
 * where, or why not; while what the user set is not yet applied, that it is
 * getting there. Turning phones off never reads as done before the endpoint
 * stops.
 */
export function describe(
  shown: ShownConnections,
  status: PhoneStatus | undefined,
  saved: boolean,
): string {
  if (!status) return 'Checking…';
  const { endpoint, listener } = status;
  if (!shown.phones)
    return endpoint.state === 'off' && listener.state === 'off'
      ? status.phones.length
        ? 'Phones can’t connect to this computer.'
        : 'No phone is paired, so nothing runs for phones.'
      : 'Stopping… phones can still connect until this computer stops listening.';
  if (!saved) return 'Applying…';
  switch (endpoint.state) {
    case 'failed':
      return endpoint.portInUse
        ? `Not ready: UDP port ${endpoint.port} is in use by another program. Choose another port under Advanced.`
        : `Not ready: ${endpoint.error}`;
    case 'ready': {
      if (shown.relays === 'none')
        return endpoint.addrs.length
          ? 'Ready: direct only. Phones on the same network or a VPN can connect.'
          : 'Not ready: this computer has no network address phones can reach.';
      const relays = endpoint.relays ?? [];
      const connected =
        relays.some((relay) => relay.state === 'connected') ||
        (!endpoint.relays && !!endpoint.homeRelay);
      const meanwhile = endpoint.addrs.length
        ? ' Phones on the same network or a VPN can connect.'
        : '';
      if (connected) {
        const { network } = endpoint;
        return network && !network.udpV4 && !network.udpV6
          ? 'Ready: phones can reach this computer from anywhere, through the relay. No UDP: this network blocks it, so phones can’t connect directly.'
          : 'Ready: phones can reach this computer from anywhere.';
      }
      const unreachable = relays.find((relay) => relay.state === 'unreachable');
      if (unreachable)
        return `Can’t reach the relay ${relayHost(unreachable.url)}${unreachable.error ? `: ${unreachable.error}` : ''}.${meanwhile}`;
      return endpoint.addrs.length
        ? 'Connecting to the relay… Phones on the same network or a VPN can connect meanwhile.'
        : 'Connecting to the relay…';
    }
    default:
      return 'Starting…';
  }
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { checkProvider } from './providerCheck';
import { presetEnv } from './ProviderSettings';
import type { ProviderConfig, ProviderPreset } from './types';

/** A provider River Pilot found without being told of it, which "Add provider" offers first. */
export interface FoundProvider {
  preset: ProviderPreset;
  /** A server answering on this machine, or a key already in the host's environment. */
  kind: 'local' | 'env';
  /** How many models a local server listed. */
  models?: number;
  /** The environment variable that holds the key. */
  env?: string;
}

/** Whether `a` and `b` are one server's address: compared without case or a trailing slash. */
export function sameServer(a: string, b: string): boolean {
  const trim = (url: string) => url.trim().replace(/\/+$/, '').toLowerCase();
  return trim(a) === trim(b);
}

/** Whether a provider is set up at one of `preset`'s own addresses. */
function serverSetUp(preset: ProviderPreset, providers: readonly ProviderConfig[]): boolean {
  return providers.some((provider) =>
    preset.providers.some((template) => sameServer(provider.baseUrl, template.baseUrl)),
  );
}

/**
 * What can be added with nothing typed: each local preset whose server answers now, then
 * each key preset whose variable the host has set. A local server is asked for its models
 * once per mount (a server that is not running is the normal case, and says nothing); a key
 * in the environment is offered on the host's word alone, as no key goes anywhere until
 * the user asks. Nothing is asked of a host that cannot check a provider.
 */
export function useFoundProviders(
  presets: readonly ProviderPreset[] | undefined,
  providers: readonly ProviderConfig[],
  canCheck: boolean,
): FoundProvider[] {
  // The models each local preset's server listed, by preset.
  const [listed, setListed] = useState<Readonly<Record<string, number>>>({});
  const asked = useRef(new Set<string>());
  // Set again on every mount: StrictMode runs each effect's cleanup once before the real mount.
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!canCheck || !presets) return;
    for (const preset of presets) {
      if (preset.connect !== 'local' || !preset.providers.length) continue;
      if (asked.current.has(preset.id) || serverSetUp(preset, providers)) continue;
      asked.current.add(preset.id);
      Promise.all(preset.providers.map((provider) => checkProvider(provider))).then(
        (answers) => {
          if (!live.current || answers.some((answer) => answer.error !== undefined)) return;
          const models = answers.reduce((sum, answer) => sum + (answer.models?.length ?? 0), 0);
          setListed((before) => ({ ...before, [preset.id]: models }));
        },
        // A host that could not ask found nothing.
        () => {},
      );
    }
  }, [presets, providers, canCheck]);
  return useMemo(() => {
    const local: FoundProvider[] = [];
    const env: FoundProvider[] = [];
    for (const preset of presets ?? []) {
      if (preset.connect === 'local') {
        const models = listed[preset.id];
        if (canCheck && models !== undefined && !serverSetUp(preset, providers))
          local.push({ preset, kind: 'local', models });
      } else if (preset.connect === 'key' && preset.keyInEnvironment === true) {
        const variable = presetEnv(preset);
        const reads = (provider: ProviderConfig) =>
          provider.preset === preset.id && provider.credential === `env:${variable}`;
        if (variable && !providers.some(reads)) env.push({ preset, kind: 'env', env: variable });
      }
    }
    return [...local, ...env];
  }, [presets, providers, canCheck, listed]);
}

/**
 * How `text` starts that marks it as one of `preset`'s keys: the longest of its prefixes
 * the text begins with, empty when none does.
 */
export function keyMark(preset: ProviderPreset, text: string): string {
  const key = text.trim();
  return (preset.keyPrefixes ?? [])
    .filter((prefix) => prefix && key.startsWith(prefix))
    .reduce((longest, prefix) => (prefix.length > longest.length ? prefix : longest), '');
}

/**
 * Whose key `text` is, by how it starts: the one preset with a prefix it begins with. None
 * when no preset claims it, or more than one does.
 */
export function keyOwner(
  presets: readonly ProviderPreset[],
  text: string,
): ProviderPreset | undefined {
  const owners = presets.filter((preset) => keyMark(preset, text) !== '');
  return owners.length === 1 ? owners[0] : undefined;
}

/**
 * Whether `text` has the shape of an API key: one token of 20 characters or more, with no
 * space in it. An address has that shape too and is none, so one with a scheme is left out.
 */
export function looksLikeKey(text: string): boolean {
  return text.length >= 20 && !/\s/.test(text) && !text.includes('://');
}

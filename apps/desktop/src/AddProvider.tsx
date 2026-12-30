import { openWebUrl, safeWebUrl } from './openLink';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { AccountBlocked, type ChatgptAccount, useSignIn } from './ChatgptControls';
import { ErrorDetails } from './ErrorDetails';
import { useEscapeAbove } from './hooks';
import { imeKey } from './keys';
import { checkProvider, hostOf, modelCount, problemOf, problemText } from './providerCheck';
import {
  type FoundProvider,
  keyMark,
  keyOwner,
  looksLikeKey,
  sameServer,
  useFoundProviders,
} from './providerDiscovery';
import { ProviderIcon } from './ProviderIcon';
import {
  API_LABELS,
  PresetNotice,
  type PresetChoice,
  accountLabels,
  fromPreset,
  groupModels,
  presetAccount,
  presetEnv,
  presetSignIn,
  singleAccountProvider,
} from './ProviderSettings';
import { track } from './usage';
import type { ModelList, ProviderApi, ProviderConfig, ProviderPreset, SignInConfig } from './types';

/** A section of the picker: how its presets connect. A local server and a custom one are both one's own. */
type PickerSection = 'sign-in' | 'key' | 'own';

/** How the picker groups presets, in this order. */
const SECTIONS: [PickerSection, string][] = [
  ['sign-in', 'Sign in with an account'],
  ['key', 'Use an API key'],
  ['own', 'Run your own'],
];

function sectionOf(preset: ProviderPreset): PickerSection {
  return preset.connect === 'sign-in' || preset.connect === 'key' ? preset.connect : 'own';
}

/** Nonempty sections, each with its presets in the host's order. */
function grouped(presets: readonly ProviderPreset[]) {
  return SECTIONS.map(([key, title]) => ({
    key,
    title,
    // An account says what it gives in a row; a key or a server is known by its name, on a tile.
    tiles: key !== 'sign-in',
    presets: presets.filter((preset) => sectionOf(preset) === key),
  })).filter((section) => section.presets.length > 0);
}

/**
 * The presets that match every one of `terms`, best first: by the start of
 * their name, then a word in it, then their id, then what they say of
 * themselves (`Gemini` finds Google). Within each, the host's order.
 */
export function search(presets: readonly ProviderPreset[], terms: readonly string[]) {
  const rank = (preset: ProviderPreset) => {
    const name = preset.name.toLowerCase();
    const words = name.split(/[\s()·-]+/);
    const section = SECTIONS.find(([key]) => key === sectionOf(preset))?.[1] ?? '';
    const about = `${name} ${preset.id} ${preset.description} ${section}`.toLowerCase();
    if (!terms.every((term) => about.includes(term))) return -1;
    if (name.startsWith(terms[0]) && terms.every((term) => name.includes(term))) return 0;
    if (terms.every((term) => words.some((word) => word.startsWith(term)))) return 1;
    if (terms.every((term) => `${name} ${preset.id}`.includes(term))) return 2;
    return 3;
  };
  return presets
    .map((preset, order) => ({ preset, order, rank: rank(preset) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.preset);
}

/** Whether a provider of `preset` is set up already. */
function added(preset: ProviderPreset, providers: readonly ProviderConfig[]): boolean {
  return providers.some((provider) => provider.preset === preset.id);
}

/** A custom server's name until one is given: its host, without `www.` or `api.`. */
export function serverName(baseUrl: string): string {
  try {
    const url = new URL(baseUrl.trim());
    if (url.hostname === 'localhost' || /^[\d.]+$|^\[/.test(url.hostname)) return url.host;
    return url.hostname.replace(/^(www|api)\./, '');
  } catch {
    return '';
  }
}

function isHttpUrl(text: string): boolean {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * "a" or "an" before a provider's name, by how it is said: a vowel, or a letter spelled out
 * (the x of xAI, the L of LM Studio), which no small letter follows.
 */
function article(name: string): string {
  return /^[aeiou]/i.test(name) || /^[fhlmnrsxFHLMNRSX](?![a-z])/.test(name) ? 'an' : 'a';
}

export interface AddProviderProps {
  /** The presets this host and desktop can add, in the host's order. */
  presets: ProviderPreset[];
  /** The providers there are. */
  providers: readonly ProviderConfig[];
  signIns: Readonly<Record<string, SignInConfig>>;
  chatgpt: ChatgptAccount;
  /** Whether the host checks a provider before it is added (`check_provider`). */
  canCheck: boolean;
  /** The model list, to count a signed-in provider's models. */
  models: ModelList | undefined;
  /** Providers whose models are being listed after a sign-in. */
  loading?: readonly string[];
  /**
   * What the sheet opens on in place of the picker: a preset chosen before it opened, a
   * provider found already, which it goes on to connect, or one vendor's ways to connect, to
   * choose between. Not a sign-in preset whose one account is there already
   * (`singleAccountProvider`): that one opens in Settings.
   */
  first?: ProviderPreset | FoundProvider | Ways;
  /**
   * The model new threads start on, and how to change it (`provider/model`; true once
   * saved). Given, a provider added with a key is offered its recommended model for them.
   */
  defaultModel?: { current: string; set(model: string): Promise<boolean> };
  /** Saves `providers` after the ones there are, and `signIn` before them; true once saved. */
  add(
    providers: ProviderConfig[],
    signIn?: { account: string; config: SignInConfig },
  ): Promise<boolean>;
  /** Takes back providers `add` saved, by id; true once saved. */
  remove(ids: readonly string[]): Promise<boolean>;
  /** Closes the sheet on the row of the provider `id` leads. */
  show(id: string, source: 'existing' | 'added'): void;
  close(): void;
  fail(error: unknown): void;
}

/** One vendor's ways to connect, for a sheet opened to choose between them. */
export interface Ways {
  /** Whose they are, as the sheet's title says it. */
  name: string;
  /** What they connect, in a sentence over the choice between them. */
  about?: string;
  /** Their logo, where the name has one of its own: one SVG path, as a preset's `icon`. */
  icon?: string;
  /** The presets that connect them. One is no choice: the sheet opens on it, under `name`. */
  ways: ProviderPreset[];
}

/** Open the picker or go directly to a provider. */
export type SheetOpening = Pick<AddProviderProps, 'first'>;

/** What a connect step opens with, from the picker or from the step before it. */
interface Start {
  /** A key for its field, checked at once. */
  key?: string;
  /** The key is read from the preset's environment variable, and checked at once. */
  env?: boolean;
  /** The models its server listed when it was found: checked a moment ago, it is saved at once. */
  found?: number;
}

/** How a provider found without being told of it connects: a server as it was checked, a key from its variable. */
function startOf(entry: FoundProvider): Start {
  return entry.kind === 'local' ? { found: entry.models ?? 0 } : { env: true };
}

/**
 * "Add provider": a sheet over Settings that lists the presets, searchable
 * and grouped by how one connects, then connects the one chosen. A sign-in
 * goes straight to the browser; a key, a local server or a custom one is
 * checked by listing its models before it is saved. What can be added with
 * nothing typed comes first: a server running here, a key in the environment.
 * Escape goes back a step.
 */
export function AddProvider(props: AddProviderProps) {
  const { close } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const { first } = props;
  const foundFirst = first && 'kind' in first ? first : undefined;
  // One vendor's ways to connect, for a sheet opened under its name, until the whole list is
  // asked for: to choose between, where there is more than one.
  const [ways, setWays] = useState(() => (first && 'ways' in first ? first : undefined));
  const choice = ways && ways.ways.length > 1 ? ways : undefined;
  const [chosen, setChosen] = useState<{ preset: ProviderPreset; start?: Start } | null>(() => {
    if (foundFirst) return { preset: foundFirst.preset, start: startOf(foundFirst) };
    if (ways) return ways.ways.length === 1 ? { preset: ways.ways[0] } : null;
    return first && !('kind' in first) && !('ways' in first) ? { preset: first } : null;
  });
  // Whether the step showing was chosen here, in the sheet: one the sheet opened on has
  // nowhere to go back to.
  const [picked, setPicked] = useState(false);
  // A way opened under its vendor's name goes on under it, and its logo; a step gone on to
  // from it does not.
  const called = ways?.ways.some((way) => way.id === chosen?.preset.id) ? ways.name : undefined;
  const mark = called ? ways?.icon : undefined;
  const [note, setNote] = useState('');
  // Asked here, not in the picker: once for the sheet, however often one comes back to its list.
  // A sheet opened on what was found already does not look again.
  const found = useFoundProviders(props.presets, props.providers, props.canCheck && !foundFirst);
  // What Escape and closing the sheet do: the step under way says, as it
  // owns what is under way (a check to drop, a sign-in to take back).
  const step = useRef<StepHandlers>({ escape: close, dismiss: close });
  const register = useCallback((handlers: StepHandlers) => {
    step.current = handlers;
  }, []);
  const dismiss = useCallback(() => step.current.dismiss(), []);
  useEscapeAbove(() => step.current.escape());
  useEffect(() => {
    const element = dialog.current!;
    if (typeof element.showModal === 'function' && !element.open) element.showModal();
    else element.setAttribute('open', '');
    // Opening a modal dialog focuses its first control, the close button: the search goes first.
    element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    return () => {
      if (typeof element.close === 'function') element.close();
    };
  }, []);
  const choose = (preset: ProviderPreset, start?: Start) => {
    setNote('');
    const existing = singleAccountProvider(preset, props.providers);
    if (existing) props.show(existing.id, 'existing');
    else {
      setChosen({ preset, start });
      setPicked(true);
    }
  };
  const back = (message = '') => {
    setChosen(null);
    setNote(message);
  };
  // Another to add is any of them: the whole list, whatever the sheet opened under.
  const again = () => {
    setWays(undefined);
    back();
  };
  return (
    <dialog
      ref={dialog}
      className="modal add-provider"
      data-step={chosen ? 'connect' : choice ? 'ways' : 'pick'}
      aria-labelledby="add-provider-title"
      onCancel={(event) => event.preventDefault()}
      onClick={(event) => {
        // A click on the dimmed window around the sheet, not in it.
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <div className="add-provider-body">
        {!chosen && choice ? (
          <WaysStep ways={choice} choose={choose} close={close} register={register} />
        ) : !chosen ? (
          <Picker
            presets={props.presets}
            providers={props.providers}
            found={found}
            note={note}
            choose={choose}
            close={close}
            register={register}
          />
        ) : chosen.preset.connect === 'sign-in' ? (
          <SignInStep
            key={chosen.preset.id}
            {...props}
            preset={chosen.preset}
            called={called}
            mark={mark}
            direct={!picked}
            back={back}
            again={again}
            register={register}
            dismiss={dismiss}
          />
        ) : (
          <ConnectStep
            key={chosen.preset.id}
            {...props}
            preset={chosen.preset}
            called={called}
            mark={mark}
            direct={!picked}
            start={chosen.start}
            choose={choose}
            back={back}
            again={again}
            register={register}
            dismiss={dismiss}
          />
        )}
      </div>
    </dialog>
  );
}

/**
 * A preset as the picker lists it: its mark and its name, and in a row what it says of
 * itself. A tile leaves that to its tooltip and its description.
 */
function PresetFace({
  preset,
  row,
  badges,
}: {
  preset: ProviderPreset;
  row: boolean;
  badges?: ReactNode;
}) {
  return (
    <>
      <ProviderIcon preset={preset} name={preset.name} />
      <span className="add-provider-option-text">
        <span className="add-provider-option-name">
          {preset.name}
          {badges}
        </span>
        {row && <span className="muted">{preset.description}</span>}
      </span>
    </>
  );
}

/**
 * The picker's list with nothing to choose: every preset under how one connects, as "Add
 * provider" lists them. The setup wizard shows it as a picture of what can be used.
 */
export function PresetGallery({ presets }: { presets: readonly ProviderPreset[] }) {
  return (
    <div className="add-provider-list">
      {grouped(presets).map((section) => (
        <div key={section.key} className="add-provider-group">
          <h3 className="add-provider-section">{section.title}</h3>
          <div className={section.tiles ? 'add-provider-tiles' : 'add-provider-rows'}>
            {section.presets.map((preset) => (
              <div
                key={preset.id}
                className="add-provider-option"
                title={section.tiles ? preset.description : undefined}
              >
                <PresetFace preset={preset} row={!section.tiles} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** What Escape does while a step shows, and what closing the sheet does. */
interface StepHandlers {
  escape(): void;
  dismiss(): void;
}

/**
 * Runs `run` when the component that calls it goes for good: not on the
 * unmount StrictMode rehearses, which mounts it again at once.
 */
function useUnmount(run: () => void) {
  const latest = useRef(run);
  const live = useRef(false);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // A rehearsal mounts it again before this runs.
      queueMicrotask(() => {
        if (!live.current) latest.current();
      });
    };
  }, []);
}

/**
 * Whether the component that calls it is there still, for work that answers later. False
 * the moment it goes; true again at once after the unmount StrictMode rehearses.
 */
function useLive() {
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}

/** Makes the step that calls it the one Escape and closing the sheet ask. */
function useStep(register: (handlers: StepHandlers) => void, handlers: StepHandlers) {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    register({ escape: () => latest.current.escape(), dismiss: () => latest.current.dismiss() });
  }, [register]);
}

function Header({
  title,
  preset,
  icon,
  back,
  busy = false,
  close,
}: {
  title: string;
  preset?: ProviderPreset;
  /** A logo to show in place of the preset's. */
  icon?: string;
  back?: () => void;
  /** Work under way that going back would leave behind. */
  busy?: boolean;
  close(): void;
}) {
  return (
    <header className="add-provider-head">
      {back && (
        <button
          type="button"
          className="add-provider-back"
          aria-label="Back"
          disabled={busy}
          onClick={back}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 4l-4 4 4 4" />
          </svg>
        </button>
      )}
      {preset && <ProviderIcon preset={icon ? { ...preset, icon } : preset} name={preset.name} />}
      <h2 id="add-provider-title">{title}</h2>
      <button type="button" className="add-provider-close" aria-label="Close" onClick={close}>
        ×
      </button>
    </header>
  );
}

/**
 * What a step says it does, under a title that only names it: it adds what its preset says it
 * is. A preset's description is written to follow "Add".
 */
function stepAbout(preset: ProviderPreset): string {
  return `Add ${preset.description}`;
}

/** What choosing a way to connect is called: by how it connects. */
function wayName(preset: ProviderPreset): string {
  if (preset.connect === 'sign-in') return `Sign in with ${preset.name}`;
  if (preset.connect === 'key') return 'Connect with an API key';
  return preset.name;
}

/**
 * One vendor's ways to connect, to choose between: an account to sign in to, a key to bring.
 * A button each, named for what choosing it does, with "or" between them. Back from the way
 * chosen is back here.
 */
function WaysStep({
  ways,
  choose,
  close,
  register,
}: {
  ways: Ways;
  choose(preset: ProviderPreset): void;
  close(): void;
  register(handlers: StepHandlers): void;
}) {
  useStep(register, { escape: close, dismiss: close });
  return (
    <>
      <Header title={ways.name} preset={ways.ways[0]} icon={ways.icon} close={close} />
      <div className="add-provider-ways">
        {ways.about && <p className="muted">{ways.about}</p>}
        {ways.ways.map((preset, index) => (
          <Fragment key={preset.id}>
            {index > 0 && <div className="add-provider-or">or</div>}
            <button
              type="button"
              className="add-provider-way"
              data-autofocus={index === 0 || undefined}
              onClick={() => choose(preset)}
            >
              {wayName(preset)}
            </button>
          </Fragment>
        ))}
      </div>
    </>
  );
}

/** A provider found without being told of it, with the one click that adds it. */
export function FoundRow({
  entry,
  disabled = false,
  use,
}: {
  entry: FoundProvider;
  disabled?: boolean;
  use(): void;
}) {
  const { preset } = entry;
  const local = entry.kind === 'local';
  const title = useId();
  return (
    <div className="add-provider-found-row">
      <ProviderIcon preset={preset} name={preset.name} />
      <span className="add-provider-found-text">
        <strong id={title}>
          {local ? `${preset.name} is running` : `${preset.name} key in your environment`}
        </strong>
        <span className="muted">
          {local ? (
            `${modelCount(entry.models ?? 0)} at ${hostOf(preset.providers[0]?.baseUrl ?? '')}`
          ) : (
            <>
              <code>{entry.env}</code> · read each time, never copied
            </>
          )}
        </span>
      </span>
      <button type="button" aria-describedby={title} disabled={disabled} onClick={use}>
        {local ? 'Connect' : 'Use it'}
      </button>
    </div>
  );
}

function Picker({
  presets,
  providers,
  found,
  note,
  choose,
  close,
  register,
}: {
  presets: ProviderPreset[];
  providers: readonly ProviderConfig[];
  found: readonly FoundProvider[];
  note: string;
  choose(preset: ProviderPreset, start?: Start): void;
  close(): void;
  register(handlers: StepHandlers): void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  // The pointer is choosing, as it was when it opened the sheet: then only the option under
  // it is marked, none once it has moved off, and Enter picks nothing the eye cannot see.
  const [pointing, setPointing] = useState(
    () => document.documentElement.dataset.input === 'pointer',
  );
  // A key pasted into the search: held here and never shown, it goes with the preset picked for it.
  const [held, setHeld] = useState('');
  const searchBox = useRef<HTMLInputElement>(null);
  const ids = useId();
  useStep(register, {
    escape: () => {
      if (query) setQuery('');
      else if (held) setHeld('');
      else close();
    },
    dismiss: close,
  });
  // Back from a step, the search has the focus again.
  useEffect(() => searchBox.current?.focus(), []);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = grouped(presets);
  // Grouped by how one connects; a search lists what matches best first, each in a row.
  const sections = terms.length
    ? [{ key: 'matches', title: '', tiles: false, presets: search(presets, terms) }].filter(
        (section) => section.presets.length > 0,
      )
    : all;
  // The options in reading order, each with whether its grid goes on to its left and right.
  const places = sections.flatMap((section) =>
    section.presets.map((preset, at) => ({
      preset,
      left: section.tiles && at > 0,
      right: section.tiles && at < section.presets.length - 1,
    })),
  );
  const shown = places.map((place) => place.preset);
  const current = Math.min(active, shown.length - 1);
  const optionId = (preset: ProviderPreset) => `${ids}-${preset.id}`;
  useEffect(() => {
    const option = shown[current];
    if (!option) return;
    document.getElementById(optionId(option))?.scrollIntoView?.({ block: 'nearest' });
  });
  const custom = presets.find((preset) => preset.connect === 'custom');
  const keyed = presets.filter((preset) => preset.connect === 'key');
  const owner = held ? keyOwner(keyed, held) : undefined;
  // A held key goes into the field of the preset picked, when it has one.
  const pick = (preset: ProviderPreset) =>
    choose(preset, held && preset.connect === 'key' ? { key: held } : undefined);
  const drop = () => {
    setHeld('');
    searchBox.current?.focus();
  };
  return (
    <>
      <Header title="Add provider" close={close} />
      <input
        ref={searchBox}
        type="search"
        className="add-provider-search"
        aria-label="Search providers"
        placeholder="Search providers, or paste an API key"
        data-autofocus
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${ids}-list`}
        aria-activedescendant={shown[current] ? optionId(shown[current]) : undefined}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setPointing(false);
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData('text').trim();
          if (!looksLikeKey(text)) return;
          // A key never goes into the search, which would show it in the clear.
          event.preventDefault();
          setHeld(text);
          setQuery('');
          // Enter adds it where it belongs: to its own provider, else from the first that takes a key.
          const target = keyOwner(keyed, text) ?? keyed[0];
          const listed = all.flatMap((section) => section.presets);
          setActive(target ? Math.max(0, listed.indexOf(target)) : 0);
          setPointing(false);
        }}
        onKeyDown={(event) => {
          if (imeKey(event.nativeEvent)) return;
          // The keys take over from the pointer: the first shows where they are.
          if (pointing && ['ArrowDown', 'ArrowUp', 'Enter', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            setPointing(false);
            return;
          }
          const move = (to: number) => {
            event.preventDefault();
            setActive(Math.max(0, Math.min(shown.length - 1, to)));
          };
          const place = places[current];
          if (event.key === 'ArrowDown') move(current + 1);
          else if (event.key === 'ArrowUp') move(current - 1);
          // With nothing typed there is no caret to move: Left and Right go along a grid's tiles.
          else if (event.key === 'ArrowRight' && !query && place?.right) move(current + 1);
          else if (event.key === 'ArrowLeft' && !query && place?.left) move(current - 1);
          else if (event.key === 'Home' && !query) move(0);
          else if (event.key === 'End' && !query) move(shown.length - 1);
          else if (event.key === 'Enter' && shown[current]) {
            event.preventDefault();
            pick(shown[current]);
          }
        }}
      />
      {note && (
        <p className="muted add-provider-note" role="status">
          {note}
        </p>
      )}
      <div className="add-provider-pick" data-pointing={pointing || undefined}>
        {held && (
          <div className="add-provider-hint" role="status">
            {owner && <ProviderIcon preset={owner} name={owner.name} />}
            <span className="add-provider-hint-text">
              {owner ? (
                <>
                  <strong>
                    This looks like {article(owner.name)} {owner.name} key
                  </strong>
                  <span className="muted">
                    {/* Only how it starts, which says whose it is: the key itself is never shown. */}
                    <code>
                      {keyMark(owner, held)}
                      <span aria-hidden="true">{'•'.repeat(8)}</span>
                    </code>{' '}
                    · not sent anywhere yet
                  </span>
                </>
              ) : (
                'That looks like a key, but River Pilot can’t tell whose. Pick its provider and it goes in for you.'
              )}
            </span>
            <button type="button" onClick={drop}>
              Clear
            </button>
            {owner && (
              <button type="button" className="primary" onClick={() => pick(owner)}>
                Add {owner.name}
              </button>
            )}
          </div>
        )}
        {!terms.length && found.length > 0 && (
          <section className="add-provider-group" aria-labelledby={`${ids}-found`}>
            <h3 id={`${ids}-found`} className="add-provider-section">
              Found on this computer
            </h3>
            <div className="add-provider-rows">
              {found.map((entry) => (
                <FoundRow
                  key={`${entry.kind}-${entry.preset.id}`}
                  entry={entry}
                  use={() => choose(entry.preset, startOf(entry))}
                />
              ))}
            </div>
          </section>
        )}
        <div className="add-provider-list" id={`${ids}-list`} role="listbox" aria-label="Providers">
          {sections.map((section) => (
            <div
              key={section.key}
              role="group"
              className="add-provider-group"
              aria-labelledby={section.title ? `${ids}-${section.key}` : undefined}
              aria-label={section.title ? undefined : 'Matching providers'}
            >
              {section.title && (
                <h3 id={`${ids}-${section.key}`} className="add-provider-section">
                  {section.title}
                </h3>
              )}
              <div className={section.tiles ? 'add-provider-tiles' : 'add-provider-rows'}>
                {section.presets.map((preset) => {
                  const index = shown.indexOf(preset);
                  const about = `${optionId(preset)}-about`;
                  return (
                    <div
                      key={preset.id}
                      id={optionId(preset)}
                      role="option"
                      aria-selected={index === current}
                      // A tile shows a name alone: what it is stays in its tooltip and its description.
                      aria-describedby={section.tiles ? about : undefined}
                      title={section.tiles ? preset.description : undefined}
                      className="add-provider-option"
                      onMouseMove={() => {
                        if (!pointing) setPointing(true);
                        if (index !== current) setActive(index);
                      }}
                      onClick={() => pick(preset)}
                    >
                      <PresetFace
                        preset={preset}
                        row={!section.tiles}
                        badges={
                          <>
                            {preset.experimental && (
                              <span className="settings-badge">Experimental</span>
                            )}
                            {added(preset, providers) && (
                              <span className="settings-badge">Added</span>
                            )}
                          </>
                        }
                      />
                      {section.tiles && (
                        <span id={about} hidden>
                          {preset.description}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {shown.length === 0 && (
          <div className="add-provider-empty" role="status">
            <p>No provider matches “{query.trim()}”.</p>
            {custom && (
              <button type="button" onClick={() => choose(custom)}>
                Connect any OpenAI-compatible server
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

type StepProps = AddProviderProps & {
  preset: ProviderPreset;
  /** What the step says it adds, for a way to connect opened under its vendor's name. */
  called?: string;
  /** The logo it shows then, where that name has one of its own. */
  mark?: string;
  /** The sheet opened on this step: it shows no way back, and Escape closes the sheet. */
  direct?: boolean;
  back(note?: string): void;
  /** Back to the list once the step has added its provider, to add another beside it. */
  again(): void;
  register(handlers: StepHandlers): void;
  /** Closes the sheet as the step under way says: its Close and a click around it. */
  dismiss(): void;
};

/**
 * What a successful add shows until Done: the provider and its models. With `offer`, it
 * asks whether new threads go on as they are or start on the model the preset recommends;
 * Done makes that change before it closes, and says so here when it could not.
 */
function Connected({
  preset,
  name,
  detail,
  offer,
  done,
  again,
  fail,
}: {
  preset: ProviderPreset;
  name: string;
  detail: string;
  /** The model new threads start on now, and the recommended one with how to start on it. */
  offer?: { current: string; model: string; set(): Promise<boolean> };
  done(): void;
  /** Back to the list of providers, to add another beside this one. */
  again(): void;
  fail(error: unknown): void;
}) {
  const ids = useId();
  const live = useLive();
  const [start, setStart] = useState(false);
  const [applying, setApplying] = useState(false);
  const [failed, setFailed] = useState(false);
  /** Makes the choice made here, then goes on: closing the sheet, or adding another. */
  const finish = async (then: () => void) => {
    if (!offer || !start) return then();
    setFailed(false);
    setApplying(true);
    let applied = false;
    try {
      applied = await offer.set();
    } catch (error) {
      fail(error);
    }
    // Closed meanwhile, the sheet has nothing more to say or to close.
    if (!live.current) return;
    if (applied) return then();
    setApplying(false);
    setFailed(true);
  };
  return (
    <>
      <div className="add-provider-done" role="status">
        <ProviderIcon preset={preset} name={name} />
        <div>
          <strong>{name} is connected</strong>
          <p className="muted">{detail}</p>
        </div>
      </div>
      {offer && (
        <div className="add-provider-choice" role="radiogroup" aria-labelledby={`${ids}-new`}>
          <span id={`${ids}-new`} className="add-provider-choice-title">
            New threads
          </span>
          <div className="add-provider-rows">
            <label className="add-provider-radio">
              <input
                type="radio"
                name={`${ids}-model`}
                checked={!start}
                disabled={applying}
                onChange={() => setStart(false)}
              />
              <span>
                Keep new threads on <code>{offer.current}</code>
              </span>
            </label>
            <label className="add-provider-radio">
              <input
                type="radio"
                name={`${ids}-model`}
                checked={start}
                disabled={applying}
                onChange={() => setStart(true)}
              />
              <span>
                Start new threads on <code>{offer.model}</code>
              </span>
              <span className="muted">
                Recommended by {preset.name}. Threads you have keep their model.
              </span>
            </label>
          </div>
        </div>
      )}
      {failed && (
        <p className="add-provider-error" role="alert">
          Couldn’t change the model new threads start on. Try again, or keep the one they have.
        </p>
      )}
      <footer className="add-provider-foot">
        <button type="button" disabled={applying} onClick={() => void finish(again)}>
          Add another
        </button>
        <button
          type="button"
          className="primary"
          autoFocus
          disabled={applying}
          onClick={() => void finish(done)}
        >
          {applying ? 'Saving…' : 'Done'}
        </button>
      </footer>
    </>
  );
}

type StepId = 'reach' | 'key' | 'models';

/** A check as its steps show it: under way, passed, or stopped by what the host answered. */
type Check = {
  /** The server asked, as it was named when the check began. */
  host: string;
  /** Whether a key went with it, which the check then has a step for. */
  keyed: boolean;
} & (
  | { state: 'running' }
  | { state: 'passed'; models: number }
  | {
      state: 'failed';
      /** What the host answered, and what that means in plain words. */
      error: string;
      message: string;
      /** The key typed for it, which the wrong provider's would explain. */
      key?: string;
    }
);

/** The step an error stops a check at: no server there to list models, its key, or the list. */
function failedStep(error: string): StepId {
  const problem = problemOf(error);
  if (problem === 'network' || problem === 'url') return 'reach';
  return problem === 'key' || problem === 'env' ? 'key' : 'models';
}

/** Whether an error is the server's own answer, an HTTP status, which says it was reached. */
function answered(error: string): boolean {
  return /\bhttp \d{3}\b/i.test(error);
}

/**
 * A check as steps, from the one answer the host gives for it: each passed, or the one its
 * error names failed. Before a failed step, only what that answer proves is marked: a
 * server that answered with a status was reached, and nothing but a list says its key was
 * accepted. While the host is asked, the first step turns and the rest wait.
 */
function CheckSteps({ check }: { check: Check }) {
  const stopped = check.state === 'failed' ? failedStep(check.error) : null;
  const steps: StepId[] = [
    'reach',
    ...(check.keyed || stopped === 'key' ? (['key'] as const) : []),
    'models',
  ];
  return (
    <ol className="add-provider-steps" aria-label="Check">
      {steps.map((step, at) => {
        const state =
          check.state === 'passed'
            ? 'passed'
            : check.state === 'running'
              ? at === 0
                ? 'running'
                : 'waiting'
              : step === stopped
                ? 'failed'
                : step === 'reach' && stopped !== 'reach' && answered(check.error)
                  ? 'passed'
                  : 'waiting';
        const passed = state === 'passed';
        const text =
          step === 'reach'
            ? `${passed ? 'Reached' : 'Reach'} ${check.host}`
            : step === 'key'
              ? passed
                ? 'Key accepted'
                : 'Check the key'
              : check.state === 'passed'
                ? `${modelCount(check.models)} listed`
                : 'List its models';
        return (
          <li key={step} data-step={step} data-state={state}>
            <span className="add-provider-step-mark" aria-hidden="true">
              {state === 'running' ? (
                <span className="add-provider-spinner" />
              ) : (
                state !== 'waiting' && (
                  <svg viewBox="0 0 12 12">
                    <path d={passed ? 'M2.5 6.2l2.4 2.4 4.6-5' : 'M3 3l6 6M9 3l-6 6'} />
                  </svg>
                )
              )}
            </span>
            {check.state === 'failed' && state === 'failed' ? (
              <ErrorDetails message={check.message} detail={check.error} />
            ) : (
              <span role={state === 'running' ? 'status' : undefined}>{text}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** The servers a check asks, as one names them: each host once. */
function hostsOf(providers: readonly ProviderConfig[]): string {
  return [...new Set(providers.map((provider) => hostOf(provider.baseUrl)))].join(', ');
}

/** What a provider just saved shows until Done. */
interface Saved {
  id: string;
  name: string;
  detail: string;
  /** The preset's recommended model, where the check listed it: its name and its reference. */
  recommended?: { model: string; reference: string };
}

/** A key preset, a local server or a custom one: what it needs, checked, then saved. */
function ConnectStep({
  preset,
  called,
  mark,
  direct,
  presets,
  providers,
  canCheck,
  defaultModel,
  start,
  add,
  show,
  close,
  choose,
  back,
  again,
  register,
  dismiss,
  fail,
}: StepProps & {
  start?: Start;
  /** Goes on to another preset's step, as the picker does. */
  choose(preset: ProviderPreset, start?: Start): void;
}) {
  // The sheet is titled by the name alone, its vendor's where it opened under one: what it
  // says under it begins "Add".
  const title = called ?? preset.name;
  // The preset as the sheet shows it: under its vendor's logo, where it opened under one.
  const shown = mark ? { ...preset, icon: mark } : preset;
  const custom = preset.connect === 'custom';
  const local = preset.connect === 'local';
  const keyed = preset.connect === 'key';
  const single = preset.providers.length === 1;
  const template = preset.providers[0];
  const env = presetEnv(preset);
  const [key, setKey] = useState(start?.key ?? '');
  const [useEnv, setUseEnv] = useState(!!start?.env && !!env);
  const [variable, setVariable] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [api, setApi] = useState<ProviderApi>(template?.api ?? 'chat');
  // What the step opens doing: a server found running was checked a moment ago and is saved,
  // and a key or a variable it was handed is checked, where the host checks. The picker hands
  // over only what is ready as it stands: no server or variable set up already, no empty key.
  const [opening] = useState<'idle' | 'checking' | 'saving'>(() =>
    start?.found !== undefined
      ? 'saving'
      : canCheck && (start?.key || (start?.env && env))
        ? 'checking'
        : 'idle',
  );
  const [phase, setPhase] = useState(opening);
  const [check, setCheck] = useState<Check | null>(() => {
    const asked = { host: hostsOf(preset.providers), keyed };
    if (start?.found !== undefined) return { ...asked, state: 'passed', models: start.found };
    return opening === 'checking' ? { ...asked, state: 'running' } : null;
  });
  const [error, setError] = useState<{
    message: string;
    /** No check could be made, which a custom server may be saved past. */
    unchecked?: boolean;
  } | null>(null);
  const [done, setDone] = useState<Saved | null>(null);
  const attempt = useRef(0);
  // Gone, by Back or however the sheet closed: no check it began saves.
  const live = useLive();
  const keyField = useRef<HTMLInputElement>(null);
  const urlField = useRef<HTMLInputElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  // The field a failed check leaves to fix. It takes the focus once the failure shows:
  // the fields are disabled while a check runs, and a disabled field takes none.
  const toFix = useRef<'url' | 'key' | null>(null);
  useEffect(() => {
    const fix = toFix.current;
    if (!fix || check?.state !== 'failed') return;
    toFix.current = null;
    const field = fix === 'url' ? urlField : keyField;
    field.current?.focus();
    // A field that is not there to fix, or is folded away, leaves trying again.
    if (document.activeElement !== field.current) submit.current?.focus();
  }, [check]);
  useStep(register, {
    escape: () => {
      if (done) show(done.id, 'added');
      else if (phase === 'checking') {
        // Stops waiting for the check; what it answers later is dropped.
        attempt.current++;
        setPhase('idle');
        setCheck(null);
      } else if (phase === 'idle') {
        if (direct) close();
        else back();
      }
    },
    dismiss: () => {
      if (done) return show(done.id, 'added');
      // A check under way saves nothing once the sheet has closed.
      attempt.current++;
      close();
    },
  });
  const address = custom || local ? baseUrl.trim() || (custom ? '' : template.baseUrl) : '';
  /** What the user gave, with `typed` for a key: the one in its field, or one just pasted there. */
  const chosen = (typed: string): PresetChoice => ({
    key: keyed && useEnv ? undefined : typed,
    env: keyed && useEnv ? variable.trim() || env : undefined,
    baseUrl: baseUrl.trim() || undefined,
    name: name.trim() || (custom ? serverName(baseUrl) : undefined),
    api: custom ? api : undefined,
  });
  const choice = chosen(key);
  const next = fromPreset(preset, providers, choice);
  const defaultName = fromPreset(preset, providers, {
    ...choice,
    name: custom ? serverName(baseUrl) : undefined,
  })[0]?.name;
  // One server is one provider: a local or custom one set up already is named, not added again.
  const twin =
    (custom || local) && address
      ? providers.find((provider) => sameServer(provider.baseUrl, address))
      : keyed && useEnv
        ? providers.find(
            (provider) =>
              provider.preset === preset.id &&
              provider.credential === next[0]?.credential &&
              sameServer(provider.baseUrl, next[0].baseUrl),
          )
        : undefined;
  const invalidUrl = !!baseUrl.trim() && !isHttpUrl(baseUrl);
  const readyWith = (typed: string) =>
    !twin &&
    !invalidUrl &&
    (keyed ? (useEnv ? !!(variable.trim() || env) : !!typed.trim()) : custom ? !!address : true);
  const ready = readyWith(key);
  const busy = phase !== 'idle';
  /** Saves `adding` and shows it connected, or says that it could not be saved. */
  const store = (
    adding: ProviderConfig[],
    checked: number | null,
    unchecked = false,
    recommended?: Saved['recommended'],
  ) =>
    add(adding).then((saved) => {
      if (!saved) {
        setPhase('idle');
        setError({ message: 'Couldn’t save the provider. Try again.' });
        return;
      }
      // How it connects, never which provider.
      track({ event: 'provider_added', kind: preset.connect });
      setDone({
        id: adding[0].id,
        name: adding[0].name || adding[0].id,
        detail:
          checked !== null
            ? `${modelCount(checked)} in the model picker.`
            : unchecked
              ? 'Added without checking it. Its models show in the model picker if it answers.'
              : 'Its models show in the model picker once River Pilot has listed them.',
        recommended,
      });
    });
  const save = (...saving: Parameters<typeof store>) => {
    setPhase('saving');
    return store(...saving);
  };
  /**
   * Asks the host what `adding` lists with the key `typed`, then saves it or marks the step
   * that stopped it. What it answers once the step has gone, or stopped waiting, is dropped.
   */
  const ask = (
    id: number,
    asked: Pick<Check, 'host' | 'keyed'>,
    adding: ProviderConfig[],
    typed: string,
  ) =>
    Promise.all(adding.map((provider) => checkProvider(provider))).then(
      (results) => {
        if (!live.current || attempt.current !== id) return;
        const failed = results.find((result) => result.error !== undefined);
        if (failed?.error !== undefined) {
          toFix.current = failedStep(failed.error) === 'reach' ? 'url' : 'key';
          setPhase('idle');
          setCheck({
            state: 'failed',
            host: asked.host,
            keyed: asked.keyed,
            error: failed.error,
            message: problemText(failed.error, {
              name: adding[0].name || preset.name,
              baseUrl: adding[0].baseUrl,
              local,
            }),
            key: keyed && !useEnv ? typed : undefined,
          });
          return;
        }
        const models = results.reduce((sum, result) => sum + (result.models?.length ?? 0), 0);
        setCheck({ state: 'passed', host: asked.host, keyed: asked.keyed, models });
        const model = preset.recommendedModel;
        const lists = model ? results.findIndex((result) => result.models?.includes(model)) : -1;
        return save(
          adding,
          models,
          false,
          model && lists >= 0 ? { model, reference: `${adding[lists].id}/${model}` } : undefined,
        );
      },
      (failure: unknown) => {
        // The host could not check it: nothing is saved unchecked but by asking.
        if (!live.current || attempt.current !== id) return;
        fail(failure);
        setPhase('idle');
        setCheck(null);
        setError({
          message: 'River Pilot couldn’t check this provider. Try again.',
          unchecked: true,
        });
      },
    );
  /** Checks, then saves, what the step adds with `typed` for its key. */
  const connect = (typed: string) => {
    if (!readyWith(typed) || busy) return;
    const adding = typed === key ? next : fromPreset(preset, providers, chosen(typed));
    setError(null);
    if (!canCheck) {
      setCheck(null);
      void save(adding, null);
      return;
    }
    const asked = { host: hostsOf(adding), keyed: keyed || (custom && !!typed.trim()) };
    setPhase('checking');
    setCheck({ state: 'running', ...asked });
    void ask(++attempt.current, asked, adding, typed);
  };
  // What it opened doing is begun here, and shows from the first frame. Once, though
  // StrictMode runs effects twice.
  const begun = useRef(false);
  useEffect(() => {
    if (begun.current) return;
    begun.current = true;
    if (opening === 'saving') void store(next, start?.found ?? null);
    else if (opening === 'checking' && check) void ask(++attempt.current, check, next, key);
    // As the step opens, with what it opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The key in the environment, taken in a click: chosen, then connected as chosen.
  const taking = useRef(false);
  useEffect(() => {
    if (!taking.current || !useEnv) return;
    taking.current = false;
    connect(key);
    // Once the choice it follows has been made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useEnv]);
  // A key pasted into its field is checked as it lands: the paste, then the change it makes.
  const pasting = useRef(false);
  const keyInput = {
    'aria-label': 'API key',
    type: 'password',
    autoComplete: 'off',
    spellCheck: false,
    value: key,
    disabled: busy,
    onPaste: () => {
      // Only where there is a check to start, and only for the change this paste makes.
      pasting.current = canCheck;
      setTimeout(() => {
        pasting.current = false;
      });
    },
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      setKey(event.target.value);
      if (!pasting.current) return;
      pasting.current = false;
      connect(event.target.value);
    },
  };
  if (done) {
    const recommended = done.recommended;
    return (
      <>
        <Header title={title} close={dismiss} />
        <Connected
          preset={shown}
          name={called ?? done.name}
          detail={done.detail}
          offer={
            defaultModel?.current && recommended
              ? {
                  current: defaultModel.current,
                  model: recommended.model,
                  set: () => defaultModel.set(recommended.reference),
                }
              : undefined
          }
          done={() => show(done.id, 'added')}
          again={again}
          fail={fail}
        />
      </>
    );
  }
  const keyUrl = safeWebUrl(preset.keyUrl);
  // A key the server refused may be another provider's, which its start says.
  const refused =
    check?.state === 'failed' && failedStep(check.error) === 'key' && check.key === key;
  const owner = refused ? keyOwner(presets, key) : undefined;
  const other = owner && owner.id !== preset.id && owner.connect === 'key' ? owner : undefined;
  return (
    <form
      className="add-provider-form"
      onSubmit={(event) => {
        event.preventDefault();
        connect(key);
      }}
      noValidate
    >
      <Header
        title={title}
        preset={shown}
        back={direct ? undefined : () => back()}
        busy={busy}
        close={dismiss}
      />
      <p className="muted">{stepAbout(preset)}</p>
      <PresetNotice preset={preset} fail={fail} />
      {custom && (
        <label>
          <span>Base URL</span>
          <input
            ref={urlField}
            aria-label="Provider base URL"
            placeholder="https://example.com/v1"
            value={baseUrl}
            autoFocus
            spellCheck={false}
            disabled={busy}
            aria-invalid={invalidUrl || undefined}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>
      )}
      {/* A key found in the environment goes first: one click, and nothing to paste. */}
      {keyed && !useEnv && env && preset.keyInEnvironment && (
        <>
          <button
            type="button"
            className="add-provider-way"
            disabled={busy}
            onClick={() => {
              taking.current = true;
              setUseEnv(true);
            }}
          >
            Use <code>{env}</code> from your environment
          </button>
          <div className="add-provider-or">or</div>
        </>
      )}
      {keyed && !useEnv && (
        // The field says what goes in it: its name is for those who cannot see that.
        <label className="add-provider-key">
          <input
            {...keyInput}
            ref={keyField}
            placeholder="Paste your API key"
            autoFocus
            aria-invalid={refused || undefined}
          />
        </label>
      )}
      {keyed && useEnv && (
        <p className="muted">
          Reads the key from <code>{variable.trim() || env}</code> in the environment River Pilot
          started from.{' '}
          <button
            type="button"
            className="add-provider-inline"
            disabled={busy}
            onClick={() => setUseEnv(false)}
          >
            Paste a key instead
          </button>
        </p>
      )}
      {custom && (
        <label>
          <span>API key</span>
          <input {...keyInput} ref={keyField} placeholder="None, if the server needs none" />
        </label>
      )}
      {local && (
        <p className="muted">
          River Pilot connects to {preset.name} at <code>{address}</code>.
        </p>
      )}
      {keyed && !useEnv && keyUrl && (
        <p className="muted add-provider-key-help">
          No key yet?{' '}
          <a
            className="add-provider-link"
            href={keyUrl}
            rel="noopener noreferrer"
            title={keyUrl}
            onClick={(event) => {
              event.preventDefault();
              void openWebUrl(keyUrl).catch(fail);
            }}
          >
            Get one at {hostOf(keyUrl).replace(/^www\./, '')}
          </a>
        </p>
      )}
      {invalidUrl && (
        <p className="add-provider-error" role="alert">
          A base URL starts with http:// or https://.
        </p>
      )}
      {twin && (
        <p className="add-provider-error" role="alert">
          {hostOf(twin.baseUrl)} is set up already, as {twin.name || twin.id}.
        </p>
      )}
      {check && <CheckSteps check={check} />}
      {other && (
        <div className="add-provider-hint" role="status">
          <ProviderIcon preset={other} name={other.name} />
          <span className="add-provider-hint-text">
            <strong>
              This looks like {article(other.name)} {other.name} key
            </strong>
            <span className="muted">
              It starts with <code>{keyMark(other, key)}</code>.
            </span>
          </span>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => choose(other, { key })}
          >
            Add {other.name} instead
          </button>
        </div>
      )}
      {error && (
        <p className="add-provider-error" role="alert">
          {error.message}
        </p>
      )}
      <details className="settings-more">
        <summary>Advanced</summary>
        <div className="add-provider-advanced">
          {single && (
            <label>
              <span>Name</span>
              <input
                aria-label="Provider name"
                placeholder={defaultName}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
          )}
          {keyed && env && (
            <label className="check">
              <input
                type="checkbox"
                checked={useEnv}
                disabled={busy}
                onChange={(event) => setUseEnv(event.target.checked)}
              />
              <span>Read the key from an environment variable</span>
            </label>
          )}
          {keyed && useEnv && (
            <label>
              <span>Environment variable</span>
              <input
                aria-label="Key environment variable"
                placeholder={env}
                value={variable}
                spellCheck={false}
                disabled={busy}
                onChange={(event) => setVariable(event.target.value)}
              />
            </label>
          )}
          {!custom && single && (
            <label>
              <span>Base URL</span>
              <input
                ref={urlField}
                aria-label="Provider base URL"
                placeholder={template.baseUrl}
                value={baseUrl}
                spellCheck={false}
                disabled={busy}
                aria-invalid={invalidUrl || undefined}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </label>
          )}
          {custom && (
            <label>
              <span>API</span>
              <select
                aria-label="Provider API"
                value={api}
                disabled={busy}
                onChange={(event) => setApi(event.target.value as ProviderApi)}
              >
                {(['chat', 'responses'] as const).map((each) => (
                  <option key={each} value={each}>
                    {API_LABELS[each]}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </details>
      <footer className="add-provider-foot">
        {custom && (check?.state === 'failed' || error?.unchecked) && (
          <button type="button" disabled={busy} onClick={() => void save(next, null, true)}>
            Save anyway
          </button>
        )}
        {/* A local server needs nothing typed: Connect has the focus. */}
        <button
          ref={submit}
          type="submit"
          className="primary"
          autoFocus={local}
          disabled={!ready || busy}
        >
          {phase === 'checking' ? 'Checking…' : phase === 'saving' ? 'Saving…' : 'Connect'}
        </button>
      </footer>
    </form>
  );
}

/**
 * A sign-in preset: its account and providers are saved, the browser opens
 * on its sign-in, and the sheet waits for it. Canceling, or a sign-in that
 * fails, takes back what was saved.
 */
function SignInStep(props: StepProps) {
  const { preset, providers, signIns, add, remove, back, close, register, dismiss, fail } = props;
  // Fixed when the step opens: what adding would add.
  const [plan] = useState(() => {
    const account = presetAccount(preset, providers);
    const next = fromPreset(
      preset,
      providers,
      { account },
      accountLabels(preset, account, signIns),
    );
    const signIn = account ? presetSignIn(preset, account, next[0]?.name || account) : undefined;
    return { account: account ?? preset.signIn ?? '', next, signIn };
  });
  const another = plan.account !== preset.signIn;
  const [phase, setPhase] = useState<'confirm' | 'saving' | 'signing' | 'failed'>(
    another ? 'confirm' : 'saving',
  );
  const started = useRef(false);
  // The sheet closed while the account was being saved: what was saved goes again.
  const abandoned = useRef(false);
  const name = plan.next[0]?.name || preset.name;
  /** Takes back what this step added; true once the host has the list without it. */
  const undo = async () => {
    const removed = await remove(plan.next.map(({ id }) => id));
    if (!removed) fail(new Error(`Could not take back the ${preset.name} providers just added`));
    return removed;
  };
  const start = async () => {
    setPhase('saving');
    const saved = await add(
      plan.next,
      plan.signIn ? { account: plan.account, config: plan.signIn } : undefined,
    );
    if (abandoned.current) {
      if (saved) await undo();
      return;
    }
    setPhase(saved ? 'signing' : 'failed');
  };
  useEffect(() => {
    if (another || started.current) return;
    started.current = true;
    void start();
    // Once, as the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useStep(register, {
    escape: () => {
      if (phase !== 'confirm' && phase !== 'failed') return;
      if (props.direct) close();
      else back();
    },
    dismiss: () => {
      if (phase === 'saving') abandoned.current = true;
      close();
    },
  });
  // However the step goes (Settings closing too), an account still being
  // saved is taken back once saved.
  const saving = useRef(false);
  useEffect(() => {
    saving.current = phase === 'saving';
  });
  useUnmount(() => {
    if (saving.current) abandoned.current = true;
  });
  const header = (
    <Header
      title={another ? `Add another ${preset.name} account` : (props.called ?? preset.name)}
      preset={preset}
      icon={props.mark}
      back={props.direct ? undefined : () => back()}
      busy={phase === 'saving' || phase === 'signing'}
      close={dismiss}
    />
  );
  if (phase === 'confirm')
    return (
      <>
        {header}
        <p className="muted">{stepAbout(preset)}</p>
        <p>
          You have a {preset.name} account here already. This adds another beside it, named {name}.
        </p>
        <PresetNotice preset={preset} fail={fail} />
        <footer className="add-provider-foot">
          <button type="button" className="primary" autoFocus onClick={() => void start()}>
            Sign in to another account
          </button>
        </footer>
      </>
    );
  if (phase === 'saving' || phase === 'failed')
    return (
      <>
        {header}
        <p className="muted">{stepAbout(preset)}</p>
        {phase === 'failed' ? (
          <p className="add-provider-error" role="alert">
            Couldn’t add {preset.name}. Try again.
          </p>
        ) : (
          <p className="add-provider-checking" role="status">
            <span className="add-provider-spinner" aria-hidden="true" />
            Setting up {preset.name}…
          </p>
        )}
        {phase === 'failed' && (
          <footer className="add-provider-foot">
            <button type="button" className="primary" autoFocus onClick={() => void start()}>
              Try again
            </button>
          </footer>
        )}
      </>
    );
  const step = {
    ...props,
    header,
    // What it says it set up: the vendor's name, where the sheet opened under one.
    name: props.called ?? name,
    leadId: plan.next[0]?.id ?? '',
    group: plan.next,
    finish: async (canceled: boolean, leaving: boolean) => {
      const removed = await undo();
      if (leaving) return;
      back(
        !removed
          ? `Couldn’t take back ${name}. Remove it from the list.`
          : canceled
            ? 'Sign-in canceled. Nothing was added.'
            : `Couldn’t cancel the ${preset.name} sign-in. Nothing was added.`,
      );
    },
  };
  return plan.account === 'chatgpt' ? (
    <SignInProgress {...step} account={props.chatgpt} label="ChatGPT" />
  ) : (
    <OAuthProgress {...step} accountName={plan.account} label={plan.signIn?.name || name} />
  );
}

type ProgressProps = StepProps & {
  header: ReactNode;
  name: string;
  /** The provider the sheet closes on: the first the step added. */
  leadId: string;
  group: ProviderConfig[];
  /** Takes back what the step added, once its sign-in is canceled (or could not be). */
  finish(canceled: boolean, leaving: boolean): Promise<void>;
};

function OAuthProgress({
  accountName,
  ...props
}: ProgressProps & { accountName: string; label: string }) {
  return <SignInProgress {...props} account={useSignIn(accountName)} />;
}

/** Waits for a sign-in the step began, and says when its models are in. */
function SignInProgress({
  preset,
  account,
  label,
  header,
  name,
  leadId,
  group,
  models,
  loading,
  show,
  close,
  again,
  register,
  finish,
  fail,
}: ProgressProps & { account: ChatgptAccount; label: string }) {
  const { status, phase, error, act, perform } = account;
  const begun = useRef(false);
  // The account operations this step started that have not settled: the
  // browser sign-in, a code sign-in, a code being checked. An account
  // refuses a cancel while one runs, so giving up waits for them.
  const running = useRef(new Set<Promise<unknown>>());
  // Whether this step started a sign-in at all, which giving up cancels.
  const started = useRef(false);
  const [opened, setOpened] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const givingUp = useRef(false);
  const [code, setCode] = useState('');
  const [codePage, setCodePage] = useState('');
  /** Runs an account operation this step owns; none once it has given up. */
  const own = <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    if (givingUp.current) return Promise.resolve(undefined);
    started.current = true;
    const run = operation();
    running.current.add(run);
    void run.finally(() => running.current.delete(run));
    return run;
  };
  const begin = () => {
    void own(() => act('begin')).finally(() => setOpened(true));
  };
  const finishSignOut = () => {
    void own(async () => {
      if (!(await act('sign_out'))) return false;
      if (givingUp.current) return false;
      return act('begin');
    }).finally(() => setOpened(true));
  };
  const beginCode = () =>
    void own(() => perform?.('code_begin') ?? Promise.resolve(undefined)).then((page) => {
      // Given up meanwhile, the page stays shut.
      if (givingUp.current || typeof page !== 'string') return;
      setCodePage(page);
      // The page may be opened on another device: one that does not open here is no error.
      void openWebUrl(page).catch(() => {});
    });
  const finishCode = () =>
    void own(() => perform?.('code_finish', code.trim()) ?? Promise.resolve(undefined));
  // The browser opens once the account's state is known, unless it is signed in already.
  useEffect(() => {
    if (!status || begun.current || givingUp.current) return;
    begun.current = true;
    if (!status.signedIn || status.requiresReauth) begin();
    // `begin` is this render's; the effect runs once the status is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);
  const signedIn = !canceling && !!status?.signedIn && status.ready;
  // Signed in, the step is done: going away then takes nothing back.
  const connected = useRef(false);
  useEffect(() => {
    connected.current = signedIn;
  });
  const awaitingCode = !!(status?.pending && status.awaitingCode);
  /**
   * Cancels the sign-in this step began, once its start has settled (an
   * account refuses a cancel while it starts one), then takes back what the
   * step added. `leaving`: the sheet has closed, and says nothing more.
   */
  const giveUp = async (leaving: boolean) => {
    if (givingUp.current) return;
    givingUp.current = true;
    if (!leaving) setCanceling(true);
    // Every operation it started settles first, however it ends.
    while (running.current.size > 0) await Promise.allSettled([...running.current]);
    let canceled = true;
    if (started.current) {
      canceled = await act('cancel');
      if (!canceled) fail(new Error(`Could not cancel the ${label} sign-in`));
    }
    await finish(canceled, leaving);
  };
  useStep(register, {
    escape: () => {
      if (signedIn) show(leadId, 'added');
      else void giveUp(false);
    },
    dismiss: () => {
      if (signedIn) return show(leadId, 'added');
      void giveUp(true);
      close();
    },
  });
  // Gone without finishing, by whatever closed it: the sign-in is canceled
  // and what the step added is taken back.
  useUnmount(() => {
    if (!connected.current) void giveUp(true);
  });
  if (signedIn) {
    const count = groupModels(group, models).length;
    const waiting = loading?.some((id) => group.some((provider) => provider.id === id));
    return (
      <>
        {header}
        <Connected
          preset={preset}
          name={name}
          detail={[
            status?.email ? `Signed in as ${status.email}` : 'Signed in',
            count > 0
              ? `${modelCount(count)} in the model picker`
              : waiting || !models
                ? 'Loading models…'
                : 'Its models show in the model picker once listed',
          ].join(' · ')}
          done={() => show(leadId, 'added')}
          again={again}
          fail={fail}
        />
      </>
    );
  }
  if (canceling)
    return (
      <>
        {header}
        <p className="add-provider-checking" role="status">
          <span className="add-provider-spinner" aria-hidden="true" />
          Canceling the sign-in…
        </p>
      </>
    );
  const signingOutFailed =
    !!status && status.signedIn && !status.ready && !status.requiresReauth && !status.pending;
  const failure = !status?.pending && phase === null ? error || status?.error : '';
  // The block has its own words; what else went wrong shows beside them.
  const problem = failure && !error && status?.appealUrl ? status.attemptError : failure;
  return (
    <>
      {header}
      <p className="muted">{stepAbout(preset)}</p>
      <PresetNotice preset={preset} fail={fail} />
      <p className="add-provider-checking" role="status">
        {(phase === 'sign_out' || (!failure && !signingOutFailed)) && (
          <span className="add-provider-spinner" aria-hidden="true" />
        )}
        {phase === 'sign_out'
          ? 'Finishing previous sign-out…'
          : signingOutFailed
            ? 'Previous sign-out didn’t finish.'
            : failure
              ? 'Sign-in didn’t finish.'
              : !status || !opened || phase === 'begin'
                ? 'Opening your browser…'
                : phase === 'code_begin'
                  ? 'Starting sign-in…'
                  : phase === 'code_finish'
                    ? 'Checking the code…'
                    : awaitingCode
                      ? `Sign in on the ${label} page, then paste the code it shows.`
                      : status.pending
                        ? 'Finish signing in in your browser.'
                        : 'Sign-in didn’t finish.'}
      </p>
      {awaitingCode && (
        <>
          {codePage && (
            <p className="muted">
              Open <code className="selectable">{codePage}</code> on any device.
            </p>
          )}
          <label>
            <span>Code</span>
            <input
              aria-label={`${label} sign-in code`}
              value={code}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              disabled={phase !== null}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && code.trim() && !imeKey(event.nativeEvent))
                  finishCode();
              }}
            />
          </label>
        </>
      )}
      {failure && status?.appealUrl && (
        <AccountBlocked label={label} appealUrl={status.appealUrl} />
      )}
      {problem && (
        <ErrorDetails
          message={
            signingOutFailed
              ? `Finish signing out of ${label} before signing in again.`
              : `Couldn’t sign in to ${label}.`
          }
          detail={problem}
        />
      )}
      <footer className="add-provider-foot">
        {status?.codeSignIn && !awaitingCode && !signingOutFailed && perform && (
          <button type="button" className="subtle" disabled={phase !== null} onClick={beginCode}>
            Sign in with a code
          </button>
        )}
        <button type="button" autoFocus onClick={() => void giveUp(false)}>
          Cancel
        </button>
        {awaitingCode ? (
          <button
            type="button"
            className="primary"
            disabled={phase !== null || !code.trim()}
            onClick={finishCode}
          >
            Finish sign-in
          </button>
        ) : signingOutFailed ? (
          <button
            type="button"
            className="primary"
            disabled={phase !== null}
            onClick={() => {
              finishSignOut();
            }}
          >
            Finish sign-out
          </button>
        ) : (
          (failure || (status && opened && !status.pending && phase === null)) && (
            <button type="button" className="primary" onClick={begin}>
              Try again
            </button>
          )
        )}
      </footer>
    </>
  );
}

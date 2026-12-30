import type { SheetOpening } from './AddProvider';
import { useProviderChoices, type Added } from './ProviderChoices';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSignIn } from './ChatgptControls';
import { SharingSwitch } from './ProviderSharing';
import { refreshSharing, useSharingOffers } from './sharingOffers';
import { SetupAppearance, SetupFrame } from './FirstRun';
import { ImportRecent } from './ImportRecent';
import { providerGroups } from './providerGroups';
import { markPreset } from './ProviderIcon';
import { accountOf, fromPreset, singleAccountProvider, useAddable } from './ProviderSettings';
import type { Config, ProviderPreset } from './types';
import { report } from './report';
import { track } from './usage';

export interface WelcomeState {
  threadId: string | null;
  dismissed: boolean;
}

export async function checkConnection(
  request: () => Promise<unknown> = () =>
    invoke('backend', { method: 'welcome_connectivity', params: {} }),
  deadline = 15000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Provider connection checks timed out. Try again.')),
          deadline,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The configuration patch that sets `preset` up: its sign-in and, ahead of
 * the providers already listed, its providers, unless a provider already
 * uses that sign-in. Empty when there is nothing to add. The host lists only
 * providers that are set up (`crate::provider::settle`), so none that still
 * needs a key or a sign-in is saved with it.
 */
export function firstRunPatch(preset: ProviderPreset, config: Config): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const account = preset.signIn;
  if (account && preset.oauth && !config.signIns?.[account])
    patch.signIns = { [account]: preset.oauth };
  const credential = account ? `session:${account}` : '';
  if (!config.providers.some((provider) => credential && provider.credential === credential))
    patch.providers = [...fromPreset(preset, config.providers, {}), ...config.providers];
  return patch;
}

/** Both setup screens must sign in to the same account they checked before adding providers. */
export async function setUpSignIn(
  preset: ProviderPreset,
  config: Config,
  setUp: (patch: Record<string, unknown>) => Promise<void>,
) {
  const existing = singleAccountProvider(preset, config.providers);
  const target = existing ? { ...preset, signIn: accountOf(existing) } : preset;
  const patch = firstRunPatch(target, config);
  if (Object.keys(patch).length) await setUp(patch);
  return target;
}

type Connection = { key: string; state: 'ready' | 'failed' };

/** The sign-in preset the person chose at first run. */
type Choice = { kind: 'sign-in'; preset: ProviderPreset };

/**
 * First-run setup: each preset offered at first run (`firstRun`) beside the
 * person's own providers, neither chosen for them, then a check that a
 * configured provider answers. One's own are added in "Add provider", opened
 * over the wizard on the provider chosen here, and any number can be added
 * before going on: the step lists them and waits for Continue. Either way only
 * adds providers: Settings adds the rest, side by side, whichever came first.
 */
export function Welcome({
  config,
  presets,
  addProvider,
  providers,
  setUp,
  startFirstThread,
  dismiss,
  prepare,
}: {
  prepare?: string;
  config: Config;
  /** Every preset; those marked `firstRun` are offered. Absent while they load. */
  presets: ProviderPreset[] | undefined;
  /** Opens "Add provider" over the wizard, with no Settings under it, on what was chosen here. */
  addProvider(opening: SheetOpening): void;
  /** Opens the provider settings, to see to a provider there already is. */
  providers(): void;
  /** Applies a configuration patch. */
  setUp(patch: Record<string, unknown>): Promise<void>;
  /** Opens the first thread, empty, for the person's own first task; false when none opened. */
  startFirstThread(): Promise<boolean>;
  dismiss(): Promise<void>;
}) {
  const [choice, setChoice] = useState<Choice>();
  // Going on with one's own providers is asked for, never assumed: adding one leaves the
  // step where it is, with the rest still to add.
  const [going, setGoing] = useState(false);
  // Choosing: back from a later step, or adding providers here. A provider that answers
  // meanwhile does not carry the step off by itself.
  const [choosing, setChoosing] = useState(false);
  const chooseAgain = () => {
    setChoice(undefined);
    setGoing(false);
    setChoosing(true);
  };
  // The account signed in here: back on the choice, it shows signed in, and what its service
  // asks is asked first.
  const [joined, setJoined] = useState<string>();
  const tracked = useRef(false);
  const choose = useChoose({
    presets: (presets ?? []).filter((preset) => preset.firstRun && preset.signIn),
    all: presets,
    config,
    joined,
    setUp,
    chose: setChoice,
    addOwn: (opening) => {
      // Once for the step, however many are added from it.
      if (!tracked.current) track({ event: 'setup_connect_chosen', choice: 'own_provider' });
      tracked.current = true;
      setChoosing(true);
      addProvider(opening);
    },
    proceed: () => {
      setChoosing(false);
      setGoing(true);
    },
  });
  if (choice?.kind === 'sign-in')
    return (
      <SignInWelcome
        key={choice.preset.id}
        preset={choice.preset}
        config={config}
        providers={providers}
        back={chooseAgain}
        // Signed in, the step is the choice again: the account there, and more to add beside it.
        done={() => {
          setJoined(choice.preset.signIn);
          chooseAgain();
        }}
        prepare={prepare}
        startFirstThread={startFirstThread}
        dismiss={dismiss}
      />
    );
  return (
    <Online
      config={config}
      online={going}
      // Back from the check of the providers added is back to the choice.
      back={chooseAgain}
      prepare={prepare}
      choosing={choosing && !going}
      joined={joined}
      dismiss={dismiss}
      startFirstThread={startFirstThread}
      providers={providers}
      choose={choose}
      later
    />
  );
}

/**
 * The first step: each first-run sign-in, the step's main button, above the
 * person's own providers, and Continue once there is a provider to go on with.
 */
function useChoose({
  presets,
  all,
  config,
  joined,
  setUp,
  chose,
  addOwn,
  proceed,
}: {
  presets: ProviderPreset[];
  /** Every preset, for one's own providers. Absent while they load. */
  all: ProviderPreset[] | undefined;
  config: Config;
  /** The account signed in on this run of setup, whether or not the configuration says so yet. */
  joined: string | undefined;
  setUp(patch: Record<string, unknown>): Promise<void>;
  chose(choice: Choice): void;
  /** Opens "Add provider" on what was chosen, or on its whole list. */
  addOwn(opening: SheetOpening): void;
  /** Goes on to the connection check with the providers there are. */
  proceed(): void;
}): Step {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const signIn = async (preset: ProviderPreset) => {
    setBusy(preset.id);
    setError('');
    try {
      const signIn = await setUpSignIn(preset, config, setUp);
      track({ event: 'setup_connect_chosen', choice: 'sign_in' });
      chose({ kind: 'sign-in', preset: signIn });
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy('');
    }
  };
  const { addable } = useAddable(all);
  const added = ownProviders(config, all);
  // A sign-in set up already says whether its account is signed in: then its button has
  // nothing left to do, and one's own providers are more to connect, not another way.
  // Its account is the one a provider of its own uses here already, as signing in would find.
  const known = presets
    .map((preset) => {
      const existing = singleAccountProvider(preset, config.providers);
      return { preset, account: existing ? accountOf(existing) : preset.signIn };
    })
    .find(({ account }) => account && (account === joined || config.signIns?.[account]));
  const { status } = useSignIn(known?.account ?? '', !!known);
  const signedIn = !!known && !!status?.signedIn && status.ready;
  const signInButton = (preset: ProviderPreset, label = `Sign in to ${preset.name}`) =>
    signedIn && preset.id === known.preset.id ? (
      // Where its button was, and in a button's frame still: done, with nothing to press.
      <span key={preset.id} className="setup-signed-in" role="status">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-7" />
        </svg>
        {status?.email ? `Signed in as ${status.email}` : 'Signed in'}
      </span>
    ) : (
      <button
        key={preset.id}
        className="primary"
        disabled={!!busy}
        onClick={() => void signIn(preset)}
      >
        {label}
      </button>
    );
  const choices = useProviderChoices({
    signIns: presets,
    presets: addable,
    providers: config.providers,
    added,
    busy: !!busy,
    signInButton,
    add: addOwn,
  });
  return {
    title: error ? 'Let’s try again.' : 'Connect a provider',
    subtitle: busy ? 'Setting up…' : choices.subtitle,
    lead: choices.lead,
    detail: error,
    busy: !!busy,
    buttons: null,
    // With a provider to go on with, the step waits to be told: more can be added first.
    proceed: config.providers.length ? proceed : undefined,
    // A signed-in account is one to go on with too, whether or not it answers yet.
    own: added.length > 0 || signedIn,
  };
}

/**
 * The providers of one's own there are, a sign-in's as one: each with the preset it is known
 * by, its own or the one whose address it points at. Never a first-run sign-in's, which the
 * step offers above and which may be there without its account signed in.
 */
function ownProviders(config: Config, presets: ProviderPreset[] | undefined): Added[] {
  return providerGroups(config.providers)
    .map(([lead]) => ({ lead, preset: markPreset(lead, presets) }))
    .filter(({ preset }) => !preset?.firstRun);
}

/**
 * Signing in to a first-run preset's account: the browser step, then back to the choice,
 * with the account signed in and more to add beside it.
 */
function SignInWelcome({
  preset,
  config,
  providers,
  back,
  done,
  prepare,
  startFirstThread,
  dismiss,
}: {
  preset: ProviderPreset;
  config: Config;
  providers(): void;
  /** Back to the choice of how to use models. */
  back(): void;
  /** The account is signed in: on to the choice again, where more can be added beside it. */
  done(): void;
  prepare?: string;
  startFirstThread(): Promise<boolean>;
  dismiss(): Promise<void>;
}) {
  const account = useSignIn(preset.signIn!);
  const { status, phase, act } = account;
  const asked = useRef(false);
  const ready = !!status?.signedIn && status.ready;
  // The first known state decides, once, whether to open the browser: not
  // when the account is signed in or a sign-in is already under way. Any
  // later attempt is the user's, from the retry step.
  useEffect(() => {
    if (asked.current || !status) return;
    asked.current = true;
    if (!ready && !status.pending) void act('begin');
  }, [status, ready, act]);
  // Signed in is not the end of the step: it goes back to the choice, once.
  const returned = useRef(false);
  useEffect(() => {
    if (!ready || returned.current) return;
    returned.current = true;
    done();
  }, [ready, done]);
  const pending =
    !ready && (status ? status.pending || phase === 'begin' : !account.error || phase === 'begin');
  const failure = account.error || status?.error || '';
  // Cancel goes back only once the attempt is cancelled; a failed cancel
  // stays here and says why.
  const cancel = async () => {
    if (await act('cancel')) back();
  };
  return (
    <Online
      config={config}
      online={ready}
      dismiss={dismiss}
      startFirstThread={startFirstThread}
      providers={providers}
      account={preset.signIn}
      // While the browser has the sign-in, going back cancels it first.
      back={pending ? () => void cancel() : back}
      prepare={prepare}
      choose={{
        title: pending ? 'Check your browser.' : 'Let’s try again.',
        subtitle: pending
          ? `Finish signing in to ${preset.name} to continue.`
          : `Signing in to ${preset.name} didn’t finish.`,
        detail: pending ? account.error : failure,
        busy: pending || phase !== null,
        buttons: pending ? (
          <button disabled={phase !== null} onClick={() => void cancel()}>
            Cancel
          </button>
        ) : (
          <button disabled={phase !== null} onClick={() => void act('begin')}>
            Sign in to {preset.name}
          </button>
        ),
      }}
    />
  );
}

interface Step {
  title: string;
  subtitle: string;
  detail: string;
  /** What comes before the step's buttons, such as an offer for signing up. */
  lead?: ReactNode;
  /** Work under way on this step (setting up, signing in). */
  busy?: boolean;
  buttons: ReactNode;
  /** Goes on from the step with what is set up, where it waits to be told. */
  proceed?(): void;
  /**
   * Whether there is something chosen to go on with, a provider of one's own or an account
   * signed in; else a provider that answers must be there.
   */
  own?: boolean;
}

/**
 * The panel: the step before going online (`choose`) until `online`, then
 * the connection check. A check runs throughout, so a provider that already
 * answers can go straight to Appearance.
 */
function Online({
  config,
  online,
  choose,
  back,
  prepare,
  choosing,
  account,
  joined,
  providers,
  later = false,
  startFirstThread,
  dismiss,
}: {
  config: Config;
  online: boolean;
  choose: Step;
  back(): void;
  prepare?: string;
  /** The person is choosing: a provider that answers does not go on by itself. */
  choosing?: boolean;
  account?: string;
  /** An account signed in on an earlier step: what its service asks is asked here too. */
  joined?: string;
  providers(): void;
  /** The choice can be put off: setup ends with no provider, to add one later. */
  later?: boolean;
  startFirstThread(): Promise<boolean>;
  dismiss(): Promise<void>;
}) {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  const key = JSON.stringify([
    config.defaultModel,
    config.models,
    config.providers,
    config.signIns,
    account,
    joined,
    online,
    attempt,
  ]);
  // A sign-in can finish while the previous account's offers are still on
  // screen. Wait for a fresh read before checking the new connection.
  const offers = useSharingOffers();
  const [read, setRead] = useState('');
  const signingIn = !!account && !online;
  const asked = account ?? joined;
  const needsRead = !!asked || config.providers.some((p) => p.credential.startsWith('session:'));
  useEffect(() => {
    if (!needsRead || signingIn) return;
    let active = true;
    void checkConnection(refreshSharing).then(
      () => {
        if (active) setRead(key);
      },
      (reason: unknown) => {
        if (!active) return;
        void report(reason);
        setError('We couldn’t check your data sharing settings.');
      },
    );
    return () => {
      active = false;
    };
  }, [key, needsRead, signingIn]);
  const reading = needsRead && read !== key;
  // On reopening setup there may be several providers. Ask about the
  // default model's account first, even if another provider already works.
  const pending = offers?.filter(
    (offer) =>
      offer.offered &&
      !offer.enabled &&
      offer.required !== false &&
      (asked
        ? offer.account === asked
        : config.providers.some((p) => p.credential === `session:${offer.account}`)),
  );
  const preferred = config.providers.find((p) => config.defaultModel.startsWith(`${p.id}/`));
  const sharing =
    !reading &&
    !signingIn &&
    (pending?.find((offer) => preferred?.credential === `session:${offer.account}`) ??
      pending?.[0]);
  const blocked = signingIn || reading || !!sharing;
  useEffect(() => {
    if (blocked) return;
    let active = true;
    void checkConnection().then(
      () => {
        if (active) setConnection({ key, state: 'ready' });
      },
      (error: unknown) => {
        if (!active) return;
        setConnection({ key, state: 'failed' });
        // Why the check failed is not the person's to read here: the step says what to do.
        void report(error);
      },
    );
    return () => {
      active = false;
    };
  }, [key, blocked]);
  const current = !blocked && connection?.key === key ? connection : undefined;
  const checking = !current && !signingIn && !error;
  // A check that fails never holds setup: the provider chosen goes on to the first thread,
  // where a thread says itself what is wrong, and with none chosen the choice stands.
  const connected = current?.state === 'ready' || (online && current?.state === 'failed');
  const [stage, setStage] = useState<'connect' | 'later' | 'first'>('connect');
  const ready = connected && !choosing;
  // A service that is not live yet, or a key to add later, need not hold setup.
  const continueAnyway = () => setStage('later');
  const finishLater = () => {
    track({ event: 'setup_finished', how: 'later' });
    void dismiss().catch((reason: unknown) => setError(String(reason)));
  };
  const start = async () => {
    if (starting) return;
    setStarting(true);
    setError('');
    try {
      if (await startFirstThread()) {
        track({ event: 'setup_finished', how: 'first_thread' });
        await dismiss();
      }
    } catch (error) {
      setError(String(error));
    } finally {
      setStarting(false);
    }
  };
  if (!error && (stage === 'later' || (ready && stage !== 'first')))
    return (
      <SetupAppearance
        prepare={prepare}
        back={() => {
          setStage('connect');
          if (stage !== 'later') back();
        }}
        next={stage === 'later' ? finishLater : () => setStage('first')}
      />
    );
  if (sharing && !error)
    return (
      <SetupFrame
        step="Connect"
        label="Welcome setup"
        className="welcome-setup"
        back={online ? back : undefined}
      >
        <h2>Help improve {sharing.name}</h2>
        <SharingSwitch
          key={`${sharing.account}:${sharing.signIn}`}
          offer={sharing}
          later={continueAnyway}
        />
      </SetupFrame>
    );
  const step: Step = error
    ? {
        title: 'One more try.',
        subtitle: 'Setup couldn’t finish. Try again.',
        detail: error,
        buttons: null,
      }
    : ready
      ? {
          title: current?.state === 'ready' ? 'You’re ready' : 'Start a thread',
          subtitle:
            current?.state === 'ready'
              ? ''
              : 'We couldn’t check your connection. You can still open a thread and try it there.',
          detail: '',
          buttons: null,
        }
      : !online
        ? choose
        : {
            title: 'Getting you online…',
            subtitle: 'Checking your configured providers.',
            detail: '',
            buttons: null,
          };
  return (
    <SetupFrame
      step={ready ? 'First thread' : 'Connect'}
      label="Welcome setup"
      className="welcome-setup"
      busy={checking || starting || !!step.busy}
      back={ready && !error ? () => setStage('connect') : online || account ? back : undefined}
    >
      <h2>{step.title}</h2>
      {step.subtitle && (
        <p className="first-run-what" role="status">
          {step.subtitle}
        </p>
      )}
      {!(online || ready || error) && step.lead}
      {ready && !error ? (
        <ImportRecent
          start={start}
          starting={starting}
          finished={() => {
            track({ event: 'setup_finished', how: 'import' });
            void dismiss().catch((reason: unknown) => setError(String(reason)));
          }}
        />
      ) : (
        <div className="row">
          {error ? (
            <>
              <button
                className="primary"
                onClick={() => {
                  setError('');
                  setAttempt((value) => value + 1);
                }}
              >
                Try again
              </button>
              <button
                onClick={() => {
                  providers();
                }}
              >
                Settings
              </button>
            </>
          ) : (
            !online && (
              <>
                {step.buttons}
                {step.proceed && (step.own || connected) && (
                  <button className="primary" disabled={step.busy} onClick={step.proceed}>
                    Continue
                  </button>
                )}
                {/* Putting it off is offered until a provider chosen here answers. */}
                {later && !(connected && choosing) && (
                  <button className="link" disabled={step.busy} onClick={continueAnyway}>
                    Set up later
                  </button>
                )}
              </>
            )
          )}
        </div>
      )}
      {step.detail && <p className="setup-said">{step.detail}</p>}
    </SetupFrame>
  );
}

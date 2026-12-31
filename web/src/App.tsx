import { batch, createEffect, createMemo, createRoot, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import { produce } from 'solid-js/store';
import { createWireClient, type WireClient } from './wire';
import { operatorFrame, parseRoute, sendFromComposer, unsentNote } from './composer-send';
import { createTreeStore, type StreamSource, type UiNode } from './tree';
import { TreeSidebar } from './TreeSidebar';
import { createChat, createChildChat, type Chat, type ChildChat } from './chat';
import { commandRow, entryToMessage, joinNewest, nextMessageId, type Message } from './transcript';
import { ChatPane, CommandSuggestions } from './ChatPane';
import { ChildBar, ChildEmpty, NoteChoice, ViewTabs, type View } from './AgentTabs';
import { StreamPanel } from './Stream';
import { formatStreamEvent, withStreamLines, type StreamLine } from '@conhost/web/stream-lines';
import { UsagePanel } from './Usage';
import { LessonsPanel, type LessonRow } from './Lessons';
import { McplPanel, type McplServerRow, type McplLiveRow, type ToolClassRow } from './Mcpl';
import { SettingsPanel, type SettingsState } from './Settings';
import { DryContext, type DryContextData } from './DryContext';
import { PinsPanel, type PinsState } from './Pins';
import { FilesPanel, FileViewerModal, type Mount, type FlatEntry, type FileViewer } from './Files';
import { ContextPanel } from './Context';
import { ContextDocument } from './ContextDocument';
import { ObserverGateScreen } from './ObserverGate';
import {
  OpsAlertStrip, HealthPanel, CREDENTIAL_ALERT_KINDS,
  type OpsAlert, type HealthSnapshot, type CredentialInfo, type CredentialAction,
} from './Health';
import { BranchPanel } from './Branches';
import { UpdateBanner, UpdateDialog } from './Update';
import { dialogStill, keptDismissal, pageRequest, type UpdateStatus, type UpdateWay } from '@conhost/web/update-text';
import { quotaMissingText, quotaMissingWhy, quotaOld, quotaReadout } from '@conhost/web/quota-text';
import { createQuotaPoll, quotaTitle, quotaTone, quotaUnreadable } from './quota';
import { PROVIDER_WAIT, PROVIDER_WAIT_RELEASED, RELEASE_PENDING, RELEASE_UNANSWERED, LatestReleases, applyHealthRead, markAlert, providerWaitRelease, releaseAnswer, releaseConfirmation, releasesUnreadableRecordsHold, withReleaseGated, writeAlert } from './health-alerts';
import { withLoadedText } from './pin-candidates';
import { HealthReads, passedGrant } from './health-reads';
import { healthReadError } from '@conhost/web/health-lookup';
import {
  AGENT_TREE_SCOPES,
  WEB_PROTOCOL_VERSION,
  isChildScope,
  type WebUiServerMessage,
  type WelcomeMessage,
  type WelcomeMessageEntry,
  type HistoryPageMessage,
  type UndoneMarksMessage,
  type TokenUsage,
  type QuotaSnapshotData,
  type PerAgentCost,
  type CallLedgerSnapshot,
  type BranchRow,
  type HostModeSnapshot,
  type SurgeryResultMessage,
  type ReleaseProviderWaitMessage,
  type OperatorLogEntryWire,
  type FleetChildWire,
} from '@conhost/web/protocol';
import {
  applyStreamEnded, applyTrace, conversationAgentOf, streamEventFor, treesShownFor, WindowFrames,
  type ShownPanels,
} from '@conhost/web/agent-streams';
import {
  Lightbox,
  HostModeToggle,
  SurgeryDialog,
  SelectionBar,
  type SurgeryRequest,
} from './Surgery';

let streamIdSeq = 0;
const streamLineId = (): number => ++streamIdSeq;

export function App() {
  const wire = createWireClient();
  const treeStore = createTreeStore();
  const treesShown = (): boolean => treesShownFor(wire.observerState(), wire.observer()?.scopes ?? null);

  const parent = createChat((page) => wire.send({ type: 'request-history', ...page }), { canAsk: () => protoMismatch() === null });
  const { setRows: setMessages } = parent;
  const [welcome, setWelcome] = createSignal<WelcomeMessage | null>(null);
  const [protoMismatch, setProtoMismatch] = createSignal<number | null>(null);
  let welcomeKey: string | null = null;
  /** The page's socket closed since the last welcome, so events were missed. */
  let socketLost = false;
  const [shownSession, setShownSession] = createSignal<string | null>(null);
  const [usage, setUsage] = createSignal<TokenUsage>({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const [credentialState, setCredentialState] = createSignal<{ scope: string; info: CredentialInfo } | null>(null);
  const lastCredentialAction = (): number | undefined => credentialState()?.info.lastAction?.at;
  const quota = createQuotaPoll(undefined, lastCredentialAction);
  const [perAgentCost, setPerAgentCost] = createSignal<PerAgentCost[]>([]);
  const [callLedger, setCallLedger] = createSignal<CallLedgerSnapshot | null>(null);
  const [draft, setDraft] = createSignal('');
  const [unsent, setUnsent] = createSignal<string | null>(null);
  // An edit ends the note for good, also when the same text is typed again.
  createEffect(() => { if (draft().trim() !== unsent()) setUnsent(null); });
  type PanelMode = 'stream' | 'usage' | 'branches';
  const [focusedId, setFocusedId] = createSignal<string | null>(null);
  const [focusedNode, setFocusedNode] = createSignal<UiNode | null>(null);
  const usageQuotaScope = (): string | null => {
    const src = focusedNode()?.streamSource;
    return src && (src.kind === 'child-event-all' || src.kind === 'child-event-agent') ? src.childName : null;
  };
  const focusedQuota = createQuotaPoll(usageQuotaScope, lastCredentialAction);
  const [panelMode, setPanelMode] = createSignal<PanelMode | null>(null);
  const [streamLines, setStreamLines] = createSignal<StreamLine[]>([]);
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set(['process:local']));
  const seenAutoExpand = new Set<string>(['process:local']);
  const [quitConfirm, setQuitConfirm] = createSignal<string[] | null>(null);

  /** agent-framework sends no `hard-down-clear`, so a `hard-down` row leaves
   *  the strip only by a dismissal. A dismissed row stays here, out of the
   *  strip, until its problem ends or changes (staysDismissed). A reload
   *  forgets it: the page can't tell whether a problem ended while it was
   *  away, and one shown again costs less than a new one hidden. */
  const [opsAlerts, setOpsAlerts] = createSignal<Map<string, OpsAlert>>(new Map());
  const alertList = createMemo(() =>
    [...opsAlerts().values()].sort((a, b) => b.at - a.at));
  const shownAlerts = createMemo(() => alertList().filter((a) => a.dismissed === undefined));
  const dismissedAlerts = createMemo(() => alertList().filter((a) => a.dismissed !== undefined));

  /** `bump`: the host raised the alert (writeAlert's `fired`). */
  const upsertOpsAlert = (
    kind: string, agent: string, message: string, bump = true, actions?: CredentialAction[],
    more: { model?: string; since?: number } = {},
  ): void => {
    setOpsAlerts((prev) => writeAlert(prev, { kind, agent, message, actions, ...more }, bump));
  };
  const removeOpsAlert = (key: string): void => {
    setOpsAlerts((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  };

  const markOpsAlert = (key: string, dismiss: boolean): void => {
    setOpsAlerts((prev) => markAlert(prev, key, dismiss));
  };

  const applyOpsAlertTrace = (e: { [k: string]: unknown }): void => {
    const kind = typeof e.kind === 'string' ? e.kind : 'unknown';
    const agent = typeof e.agentName === 'string' ? e.agentName : '?';
    const message = typeof e.message === 'string' ? e.message : '';
    if (kind.endsWith('-clear')) {
      removeOpsAlert(`${agent}:${kind.slice(0, -'-clear'.length)}`);
      return;
    }
    // A provider-wait trace rewrites the row's words for a wait the planned
    // Release buttons may not name: they go until the next health read.
    // Its model is kept: a read offers that model's waits, and those that
    // alert on their own, on this row.
    const data = e.data as { actions?: unknown; model?: unknown; since?: unknown } | undefined;
    const actions = readActions(data?.actions);
    upsertOpsAlert(kind, agent, message, true, actions ?? (kind === PROVIDER_WAIT ? [] : undefined),
      {
        ...(kind === PROVIDER_WAIT && typeof data?.model === 'string' ? { model: data.model } : {}),
        ...(typeof data?.since === 'number' ? { since: data.since } : {}),
      });
  };

  const readActions = (raw: unknown): CredentialAction[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const out: CredentialAction[] = [];
    for (const a of raw) {
      const id = (a as { id?: unknown })?.id;
      const label = (a as { label?: unknown })?.label;
      if (typeof id !== 'string' || typeof label !== 'string') continue;
      const hint = (a as { hint?: unknown })?.hint;
      out.push({ id, label, ...(typeof hint === 'string' ? { hint } : {}) });
    }
    return out.length > 0 ? out : undefined;
  };

  const credentialForScope = (): CredentialInfo | null => {
    const c = credentialState();
    return c && c.scope === panelScope() ? c.info : null;
  };

  let credentialFrameSeq = 0;
  const applyCredentialState = (c: CredentialInfo | undefined, scope: string, from: 'frame' | 'health' = 'frame'): void => {
    if (!c || c.subscription === false) return;
    if (from === 'frame') credentialFrameSeq++;
    setCredentialState({ scope, info: c });
    if (scope !== 'local') return;
    const agent = c.agent ?? '?';
    const kind = c.kind ?? 'ok';
    for (const k of CREDENTIAL_ALERT_KINDS) {
      const key = `${agent}:${k}`;
      if (k === kind) {
        const row = opsAlerts().get(key);
        if (row?.message !== c.message || (c.since !== undefined && row?.since !== c.since)) {
          upsertOpsAlert(kind, agent, c.message ?? kind, false, c.actions, { since: c.since });
        }
      } else {
        removeOpsAlert(key);
      }
    }
  };

  const runCredentialAction = (actionId: string, scope: string): void => {
    if (actionId === 'set-token') {
      const who = scope === 'local' ? 'this host' : `fleet child "${scope}"`;
      const token = window.prompt(`Paste the replacement token for ${who} (kept in memory; written to the credentials file only when that process loaded one):`);
      if (!token || !token.trim()) return;
      wire.send({ type: 'credential-action', scope, action: 'set-token', token: token.trim() });
      return;
    }
    if (actionId !== 'refresh' && actionId !== 'login' && actionId !== 'recheck') return;
    wire.send({ type: 'credential-action', scope, action: actionId });
  };

  /** A provider-wait row's Release: the agent and model as the row has them,
   *  in a frame of their own (never a command line, which would split a
   *  model with a space in it), with the session the row was read in, so the
   *  host refuses it once another is open. The host answers as it does a
   *  command, and the answer (a release or a refusal) also goes on a strip
   *  row of its own, so it shows with chat hidden. That row says the Release
   *  is waiting from the click on, and ends on this frame's answer or error
   *  reply, or (a closed socket, no answer in time) as unanswered; only the
   *  agent's latest click writes it. The next health read
   *  replans the provider-wait row from the waits still held (a row of the
   *  planner's own is gone if none is, as after a release that lifted them
   *  all; agent-framework's own row stays until dismissed, without the
   *  buttons of waits that no longer hold). A client not known to be
   *  full-authority now has no button (withReleaseGated), and sends nothing,
   *  asked again after the confirmation. `unreadableRecords`: the wait reads
   *  like agent-framework's hold for unreadable records, and the question
   *  says a restart brings that hold back, if it is that hold. The chat
   *  leaves out the answer to a click made before the page last showed
   *  another session (answersEarlierSession). */
  const RELEASE_TIMEOUT_MS = 15_000;
  const latestReleases = new LatestReleases();
  const releaseProviderWait = (frame: ReleaseProviderWaitMessage, unreadableRecords: boolean): void => {
    if (!wire.fullAuthority()) return;
    if (!window.confirm(releaseConfirmation(frame, unreadableRecords))) return;
    if (!wire.fullAuthority()) return;
    // The row is replaced at once, and an earlier click's answer for this
    // agent is not written over it; it ends on this frame's answer or error,
    // the socket closing or a timeout, and each drops the listener.
    const corrId = latestReleases.begin(frame.agent);
    upsertOpsAlert(PROVIDER_WAIT_RELEASED, frame.agent, RELEASE_PENDING, false);
    let done = false;
    const finish = (answer: string): void => {
      if (done) return;
      done = true;
      offMessage();
      clearTimeout(timer);
      disposeWatch();
      if (latestReleases.isLatest(frame.agent, corrId)) upsertOpsAlert(PROVIDER_WAIT_RELEASED, frame.agent, answer, false);
    };
    const offMessage = wire.onMessage((msg) => {
      const answer = releaseAnswer(msg, corrId);
      if (answer !== null) finish(answer);
    });
    const timer = setTimeout(() => finish(RELEASE_UNANSWERED), RELEASE_TIMEOUT_MS);
    const disposeWatch = createRoot((dispose) => {
      createEffect(on(wire.status, (s) => { if (s !== 'open') finish(RELEASE_UNANSWERED); }, { defer: true }));
      return dispose;
    });
    wire.send({ ...frame, corrId });
    if (wire.status() !== 'open') finish(RELEASE_UNANSWERED);
  };

  /** Another session is shown: the provider-wait rows and Release answers
   *  were the last session's (their Release buttons name it, and an agent
   *  this session lacks would keep its row), so they go, and no earlier
   *  click's answer writes a row; the next health read plans this one's. A
   *  dismissal was of the last session's problem too, but for the
   *  credential's, which is the host's. */
  const dropSessionRows = (): void => {
    latestReleases.forget();
    setOpsAlerts((prev) => {
      const next = new Map([...prev].filter(([, a]) => a.kind !== PROVIDER_WAIT && a.kind !== PROVIDER_WAIT_RELEASED &&
        (a.dismissed === undefined || (CREDENTIAL_ALERT_KINDS as readonly string[]).includes(a.kind))));
      return next.size === prev.size ? prev : next;
    });
  };

  const [health, setHealth] = createSignal<HealthSnapshot | null>(null);
  const [healthErr, setHealthErr] = createSignal<string | null>(null);
  const healthReads = new HealthReads();
  /** How many welcomes have come: a health read compares the count when it
   *  was asked with the count when it is answered (planHealthAlerts'
   *  welcomedSinceAsked), as a read without a session stamp asked before a
   *  welcome may be the last session's. */
  let welcomes = 0;

  const reconcileHealthAlerts = (h: HealthSnapshot, welcomesWhenAsked: number): void => {
    applyCredentialState(h.credential, 'local');
    const opts = {
      canRelease: wire.fullAuthority(), shownSession: shownSession(), welcomedSinceAsked: welcomes !== welcomesWhenAsked,
    };
    setOpsAlerts((prev) => applyHealthRead(prev, h, opts));
  };

  const loadHealth = async (force = false): Promise<void> => {
    if (healthReads.denied && !force) return;
    if (force) healthReads.cleared();
    const scope = panelScope();
    const frameSeqAtStart = credentialFrameSeq;
    const asked = healthReads.ask();
    const welcomesWhenAsked = welcomes;
    try {
      const res = await fetch(`/healthz${scopeQuery()}`, { credentials: 'same-origin' });
      if (!passedGrant(res.status)) {
        if (healthReads.refused(asked)) setHealthErr('403');
        return;
      }
      healthReads.answered(asked);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        throw new Error(healthReadError(res.status, body));
      }
      const h = (await res.json()) as HealthSnapshot;
      if (scope !== panelScope()) return;
      if (scope === 'local' && !healthReads.takeLocal(asked)) return;
      setHealth(h);
      setHealthErr(null);
      if (scope === 'local') {
        reconcileHealthAlerts(h, welcomesWhenAsked);
        takeLocalUpdate(h.update ?? null);
      }
      else if (h.credential && credentialFrameSeq === frameSeqAtStart) applyCredentialState(h.credential, scope, 'health');
    } catch (e) {
      if (scope !== panelScope()) return;
      setHealthErr(e instanceof Error ? e.message : String(e));
    }
  };

  const reconcileLocalAlerts = async (): Promise<void> => {
    if (healthReads.denied) return;
    const asked = healthReads.ask();
    const welcomesWhenAsked = welcomes;
    try {
      const res = await fetch('/healthz', { credentials: 'same-origin' });
      if (passedGrant(res.status)) healthReads.answered(asked);
      if (!res.ok) return;
      const h = (await res.json()) as HealthSnapshot;
      if (!healthReads.takeLocal(asked)) return;
      reconcileHealthAlerts(h, welcomesWhenAsked);
      takeLocalUpdate(h.update ?? null);
    } catch { }
  };

  const [localUpdate, setLocalUpdate] = createSignal<UpdateStatus | null>(null);
  const [dismissedUpdate, setDismissedUpdate] = createSignal<string | null>(null);
  const [updateDialog, setUpdateDialog] = createSignal<'restart' | 'back' | null>(null);

  const takeLocalUpdate = (update: UpdateStatus | null): void => {
    setLocalUpdate(update);
    setDismissedUpdate((line) => keptDismissal(update, line));
    setUpdateDialog((open) => dialogStill(open, update));
  };

  const sendUpdateWay = (way: UpdateWay): void => {
    setUpdateDialog(null);
    const status = localUpdate();
    const request = status === null ? null : pageRequest(way, status);
    if (isObserver() || request === null) return;
    batch(() => {
      openChat(null);
      setMobilePane('main');
    });
    wire.send(request);
  };
  const runUpdateWay = (way: UpdateWay): void => {
    if (way === 'restart' || way === 'back') setUpdateDialog(way);
    else sendUpdateWay(way);
  };
  const refreshLocalUpdate = (): void => {
    if (panelScope() === 'local') void loadHealth();
    else void reconcileLocalAlerts();
  };
  createEffect(on(() => wire.observerState(), (state) => {
    if (state === 'observer') void loadHealth(true);
  }));
  // Whether this client may release a provider wait is known only once the
  // host has welcomed it: the local alerts are planned again then (and when
  // it stops being so), so the Release buttons follow what the host will take.
  // A full client's reads are granted: a denial an observer's read left is
  // no longer this client's word, so it doesn't stop that read.
  createEffect(on(() => wire.fullAuthority(), (full) => {
    if (full) healthReads.cleared();
    refreshLocalUpdate();
  }, { defer: true }));

  const [branches, setBranches] = createSignal<BranchRow[]>([]);
  const [branchesCurrentId, setBranchesCurrentId] = createSignal<string | null>(null);
  const [branchesLoading, setBranchesLoading] = createSignal(false);

  const refreshBranches = (): void => {
    setBranchesLoading(true);
    wire.send({ type: 'request-branches' });
  };

  const checkoutBranch = (name: string): void => {
    wire.send({ type: 'command', command: `/checkout ${name}` });
  };

  const parentName = (): string => welcome()?.recipe.name ?? 'parent';
  const features = (): Set<string> => new Set(welcome()?.features ?? []);
  const isObserver = (): boolean => wire.observerState() === 'observer';
  const canRollback = (): boolean => features().has('rollback') && !isObserver();
  const canSuppress = (): boolean => features().has('suppress') && !isObserver();
  const canQuiesce = (): boolean => features().has('quiesce') && !isObserver();

  const [hostMode, setHostMode] = createSignal<HostModeSnapshot | null>(null);
  const [hostModeBusy, setHostModeBusy] = createSignal(false);
  const [surgery, setSurgery] = createSignal<SurgeryRequest | null>(null);
  const [surgeryPending, setSurgeryPending] = createSignal(false);
  const [surgeryResult, setSurgeryResult] = createSignal<SurgeryResultMessage | null>(null);
  let retryAfterQuiesce: { note: string } | null = null;
  let pendingSurgeryCorrId: string | null = null;
  const [selecting, setSelecting] = createSignal(false);
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [opLog, setOpLog] = createSignal<OperatorLogEntryWire[]>([]);
  const [opLogPath, setOpLogPath] = createSignal<string | undefined>(undefined);
  const [opLogLoading, setOpLogLoading] = createSignal(false);

  const previewOf = (m: Message): string => {
    const who = m.participant === 'assistant' ? (conversationAgentOf(welcome()) ?? 'assistant') : m.participant;
    const body = (m.text || (m.blocks ?? []).map((b) => b.kind === 'tool_use' ? `⚙ ${b.name}` : b.kind === 'media' ? `📎 ${b.mediaType}` : '').filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
    return `${who}: ${body.slice(0, 90)}${body.length > 90 ? '…' : ''}`;
  };

  const beginRollback = (storeId: string, preview?: string, chosenIn: string | null = shownSession()): void => {
    if (!canRollback() || chosenIn === null) return;
    const idx = parent.rows.findIndex((m) => m.storeId === storeId);
    const after = idx >= 0 ? parent.rows.slice(idx + 1).filter((m) => m.storeId) : [];
    setSurgeryResult(null);
    setSurgery({
      op: 'rollback',
      sessionId: chosenIn,
      messageIds: [storeId],
      previews: [
        `new tail → ${idx >= 0 ? previewOf(parent.rows[idx]!) : (preview ?? storeId)}`,
        ...after.slice(0, 12).map((m) => `leaves: ${previewOf(m)}`),
        ...(after.length > 12 ? [`… and ${after.length - 12} more`] : []),
      ],
      ...(idx >= 0 ? { affected: after.length } : {}),
    });
  };

  const toggleSelected = (storeId: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(storeId)) next.delete(storeId); else next.add(storeId);
      return next;
    });
  };
  const clearSelection = (): void => { setSelected(new Set<string>()); setSelecting(false); };
  const startSelecting = (storeId?: string): void => {
    if (!canSuppress()) return;
    setSelecting(true);
    if (storeId) setSelected((prev) => new Set(prev).add(storeId));
  };
  const beginSuppressSelected = (): void => {
    const ids = [...selected()];
    const chosenIn = shownSession();
    if (ids.length === 0 || chosenIn === null) return;
    const byId = new Map(parent.rows.filter((m) => m.storeId).map((m) => [m.storeId!, m]));
    setSurgeryResult(null);
    setSurgery({
      op: 'suppress',
      sessionId: chosenIn,
      messageIds: ids,
      previews: ids.map((id) => { const m = byId.get(id); return m ? previewOf(m) : id; }),
    });
  };

  const sendSurgery = (req: SurgeryRequest, note: string): void => {
    setSurgeryPending(true);
    const corrId = `srg-${Date.now()}`;
    pendingSurgeryCorrId = corrId;
    if (req.op === 'rollback') {
      wire.send({ type: 'rollback', messageId: req.messageIds[0], sessionId: req.sessionId, ...(note ? { note } : {}), corrId });
    } else {
      wire.send({ type: 'suppress', messageIds: req.messageIds, sessionId: req.sessionId, ...(note ? { note } : {}), corrId });
    }
  };
  const confirmSurgery = (note: string): void => {
    const req = surgery();
    if (req) sendSurgery(req, note);
  };
  const quiesceHost = (reason: string): void => {
    if (!canQuiesce()) return;
    setHostModeBusy(true);
    wire.send({ type: 'host-quiesce', ...(reason.trim() ? { reason: reason.trim() } : {}) });
  };
  const resumeHost = (): void => {
    if (!canQuiesce()) return;
    setHostModeBusy(true);
    wire.send({ type: 'host-resume' });
  };
  const quiesceAndRetry = (note: string): void => {
    retryAfterQuiesce = { note };
    setSurgeryResult(null);
    setSurgeryPending(true);
    quiesceHost(note || `${surgery()?.op ?? 'surgery'} via webui`);
  };
  const onHostMode = (hm: HostModeSnapshot): void => {
    setHostMode(hm);
    setHostModeBusy(false);
    if (retryAfterQuiesce && hm.mode === 'quiesced') {
      const req = surgery();
      const { note } = retryAfterQuiesce;
      retryAfterQuiesce = null;
      if (req) sendSurgery(req, note); else setSurgeryPending(false);
    } else if (retryAfterQuiesce && hm.mode !== 'quiescing') {
      retryAfterQuiesce = null;
      setSurgeryPending(false);
    }
  };
  const onSurgeryResult = (r: SurgeryResultMessage): void => {
    if (r.corrId !== pendingSurgeryCorrId) return;
    pendingSurgeryCorrId = null;
    setSurgeryPending(false);
    setSurgeryResult(r);
    if (r.ok) clearSelection();
    if (panelMode() === 'branches') { refreshBranches(); refreshOpLog(); }
  };
  const closeSurgery = (): void => {
    if (surgeryPending()) return;
    retryAfterQuiesce = null;
    setSurgery(null);
    setSurgeryResult(null);
  };
  const stampFor = (scope: string, chosenIn: string | undefined): { sessionId?: string } =>
    isChildScope(scope) ? {} : { sessionId: chosenIn ?? '' };
  const panelKey = (): string =>
    isChildScope(panelScope()) ? `child|${panelScope()}` : `local|${shownSession() ?? ''}`;
  const dropWhatWasPrepared = (): void => {
    retryAfterQuiesce = null;
    pendingSurgeryCorrId = null;
    setSurgery(null);
    setSurgeryResult(null);
    setSurgeryPending(false);
    clearSelection();
    parent.dropPage();
    setBranches([]);
    setBranchesCurrentId(null);
    if (isChildScope(panelScope())) return;
    setSettingsLoaded(false);
    setSettingsState(null);
    setPinsLoaded(false);
    setPinsState(null);
    if (sidebarTab() === 'settings') refreshSettings();
    if (sidebarTab() === 'pins') refreshPins();
  };
  const refreshOpLog = (): void => {
    if (!features().has('operator-log')) return;
    setOpLogLoading(true);
    wire.send({ type: 'request-operator-log', limit: 200 });
  };

  type SidebarTab = 'tree' | 'lessons' | 'mcp' | 'files' | 'context' | 'settings' | 'pins' | 'health';
  const [sidebarTab, setSidebarTab] = createSignal<SidebarTab>('tree');
  const [mainView, setMainView] = createSignal<View>('chat');
  const [childChats, setChildChats] = createSignal<ChildChat[]>([]);
  const [shownChildName, setShownChildName] = createSignal<string | null>(null);
  const childChat = (name: string | null | undefined): ChildChat | undefined => childChats().find((c) => c.name === name);
  const shownChild = (): ChildChat | undefined => childChat(shownChildName());
  const shownChat = (): Chat => shownChild() ?? parent;
  const shownBox = (): Pick<ChildChat, 'draft' | 'setDraft'> => shownChild() ?? { draft, setDraft };
  parent.setShown(true);

  /** Outside the chat view no child is shown, and the composer is the parent's. */
  const showView = (view: View, child: string | null = null): void => batch(() => {
    shownChat().setShown(false);
    setMainView(view);
    setShownChildName(child);
    if (view === 'chat') shownChat().setShown(true);
  });
  const openChat = (child: string | null): void => {
    showView('chat', child);
    shownChild()?.open();
  };
  const closeChat = (name: string): void => batch(() => {
    if (shownChildName() === name) showView('chat');
    childChat(name)?.dispose();
    setChildChats((prev) => prev.filter((c) => c.name !== name));
  });

  /** The fleet's children, each with its chat. A child that left the fleet
   *  keeps the tab that was opened. `rejoined`: the page's events of them start anew. */
  const applyFleet = (states: FleetChildWire[], rejoined: boolean): void => batch(() => {
    const names = new Set(states.map((state) => state.name));
    for (const chat of childChats()) {
      if (names.has(chat.name)) continue;
      if (chat.opened()) chat.setState(null, rejoined);
      else closeChat(chat.name);
    }
    const fresh = states.filter((state) => !childChat(state.name)).map((state) => createChildChat(state.name, wire.send));
    if (fresh.length > 0) setChildChats((prev) => [...prev, ...fresh].sort((a, b) => a.name.localeCompare(b.name)));
    for (const state of states) childChat(state.name)!.setState(state, rejoined);
  });

  /** Give a child's chat what is its own. False for what the page's other readers take. */
  const takeForChild = (msg: WebUiServerMessage): boolean => {
    if (msg.type === 'fleet-children') applyFleet(msg.children, false);
    else if (msg.type === 'child-event') childChat(msg.childName)?.takeEvent(msg.event);
    else if (msg.type === 'history-page' || msg.type === 'error' || msg.type === 'command-result') {
      const chat = childChats().find((c) => c.asked(msg.corrId));
      if (msg.type === 'history-page') chat?.takeNewest(msg);
      else if (msg.type === 'error') chat?.takeError(msg);
      else chat?.takeLines(msg.lines);
      return chat !== undefined;
    }
    return false;
  };
  // Phones: one pane at a time below md; what puts its result in the main pane switches to it.
  const [mobilePane, setMobilePane] = createSignal<'main' | 'side'>('main');
  const [dryContext, setDryContext] = createSignal<DryContextData | null>(null);

  const [panelScope, setPanelScope] = createSignal<string>('local');
  const scopeQuery = (): string =>
    panelScope() !== 'local' ? `?scope=${encodeURIComponent(panelScope())}` : '';
  const availableScopes = (): Array<{ id: string; label: string }> => {
    const w = welcome();
    const local = { id: 'local', label: w?.recipe.name ?? 'parent' };
    const children = (w?.childTrees ?? []).map(c => ({
      id: c.name,
      label: c.recipe?.name ? `${c.name} · ${c.recipe.name}` : c.name,
    }));
    return [local, ...children];
  };

  const [lessons, setLessons] = createSignal<LessonRow[]>([]);
  const [lessonsLoaded, setLessonsLoaded] = createSignal(false);
  const [lessonsModuleLoaded, setLessonsModuleLoaded] = createSignal(false);
  const refreshLessons = (): void => {
    setLessonsLoaded(false);
    wire.send({ type: 'request-lessons', scope: panelScope() });
  };

  const [mcplServers, setMcplServers] = createSignal<McplServerRow[]>([]);
  const [mcplLive, setMcplLive] = createSignal<McplLiveRow[]>([]);
  const [mcplToolClasses, setMcplToolClasses] = createSignal<ToolClassRow[] | undefined>(undefined);
  const [mcplLoaded, setMcplLoaded] = createSignal(false);
  const [mcplConfigPath, setMcplConfigPath] = createSignal('');
  const refreshMcpl = (): void => {
    setMcplLoaded(false);
    wire.send({ type: 'request-mcpl', scope: panelScope() });
  };
  const clearMcpl = (): void => {
    setMcplLoaded(false);
    setMcplServers([]);
    setMcplLive([]);
    setMcplToolClasses(undefined);
  };

  const [settingsState, setSettingsState] = createSignal<SettingsState | null>(null);
  const [settingsLoaded, setSettingsLoaded] = createSignal(false);
  const refreshSettings = (): void => {
    setSettingsLoaded(false);
    wire.send({ type: 'request-settings', scope: panelScope() });
  };

  const [pinsState, setPinsState] = createSignal<PinsState | null>(null);
  const [pinsLoaded, setPinsLoaded] = createSignal(false);
  /** The pin picker's candidates: the host's, each with its loaded row's
   *  whole text locally, where the transcript is the same session's (a
   *  local pins answer for another session is dropped). */
  const pinCandidates = () => {
    const listed = pinsState()?.candidates ?? [];
    return panelScope() === 'local' ? withLoadedText(listed, parent.rows) : listed;
  };
  const refreshPins = (): void => {
    setPinsLoaded(false);
    wire.send({ type: 'request-pins', scope: panelScope() });
  };

  /** Bumped at each undo, redo or shed on the window of the agent the
   *  panels show (WindowFrames, DQ-4): the panels built from what that
   *  window holds (Context's makeup and coverage, the compiled context)
   *  read again when it moves, and so do the pins, whose candidates leave
   *  an undone row out. */
  const [windowEpoch, setWindowEpoch] = createSignal(0);
  const readWindowPanels = (): void => {
    setWindowEpoch((n) => n + 1);
    if (sidebarTab() === 'pins') refreshPins();
  };
  /** The panels' scope and the agent they answer for: they ask by scope
   *  alone, so locally the conversation agent, and for a fleet child the
   *  agent its pins or settings answer named. Another of the child's agents
   *  moving its window asks again (WindowFrames), and an answer naming
   *  another agent reads the panels again. */
  const shownPanels = () => ({
    scope: panelScope(),
    agent: isChildScope(panelScope())
      ? pinsState()?.agent ?? settingsState()?.agent
      : conversationAgentOf(welcome()),
  });
  /** Mark the transcript's rows from `fromIndex` on as the server says an
   *  undo left them: in the conversation agent's window, or out of it. */
  const applyUndoneMarks = (marks: UndoneMarksMessage): void => {
    parent.markUndone(marks);
  };

  const [mounts, setMounts] = createSignal<Mount[]>([]);
  const [mountsLoaded, setMountsLoaded] = createSignal(false);
  const [workspaceModuleLoaded, setWorkspaceModuleLoaded] = createSignal(false);
  const [treesByMount, setTreesByMount] = createSignal<Map<string, FlatEntry[]>>(new Map());
  const [expandedMounts, setExpandedMounts] = createSignal<Set<string>>(new Set());
  const [openFile, setOpenFile] = createSignal<FileViewer | null>(null);
  const [fileLoading, setFileLoading] = createSignal(false);
  const refreshMounts = (): void => {
    setMountsLoaded(false);
    setTreesByMount(new Map<string, FlatEntry[]>());
    setExpandedMounts(new Set<string>());
    wire.send({ type: 'request-workspace-mounts', scope: panelScope() });
  };
  const expandMount = (name: string): void => {
    setExpandedMounts(prev => new Set(prev).add(name));
    if (!treesByMount().has(name)) {
      wire.send({ type: 'request-workspace-tree', mount: name, scope: panelScope() });
    }
  };
  const collapseMount = (name: string): void => {
    setExpandedMounts(prev => {
      const next = new Set(prev);
      next.delete(name);
      return next;
    });
  };
  const requestFile = (path: string): void => {
    setOpenFile(null);
    setFileLoading(true);
    wire.send({ type: 'request-workspace-file', path, scope: panelScope() });
  };

  const changePanelScope = (scope: string): void => {
    if (scope === panelScope()) return;
    setPanelScope(scope);
    setLessonsLoaded(false);
    setLessons([]);
    setMountsLoaded(false);
    setMounts([]);
    setTreesByMount(new Map<string, FlatEntry[]>());
    setExpandedMounts(new Set<string>());
    setOpenFile(null);
    setFileLoading(false);
    clearMcpl();
    setSettingsLoaded(false);
    setSettingsState(null);
    setPinsLoaded(false);
    setPinsState(null);
    setHealth(null);
    setHealthErr(null);
    const tab = sidebarTab();
    if (tab === 'lessons') refreshLessons();
    if (tab === 'files') refreshMounts();
    if (tab === 'mcp') refreshMcpl();
    if (tab === 'settings') refreshSettings();
    if (tab === 'pins') refreshPins();
    if (tab === 'health') void loadHealth(true);
  };
  let streamTokenBuffer = '';

  const FLEET_BACKFILL_LIMIT = 80;
  const childEventBuffers = new Map<string, Array<{ type: string; [k: string]: unknown }>>();
  const recordChildEvent = (childName: string, event: { type: string; [k: string]: unknown }): void => {
    if (event.type.startsWith('record:')) return;
    let buf = childEventBuffers.get(childName);
    if (!buf) {
      buf = [];
      childEventBuffers.set(childName, buf);
    }
    buf.push(event);
    if (buf.length > FLEET_BACKFILL_LIMIT) buf.splice(0, buf.length - FLEET_BACKFILL_LIMIT);
  };

  const applyWelcome = (msg: WelcomeMessage): void => {
    if (msg.protocolVersion !== WEB_PROTOCOL_VERSION) {
      setProtoMismatch(msg.protocolVersion);
      return;
    }
    setProtoMismatch(null);
    welcomes++;
    setWelcome(msg);
    if (panelScope() !== 'local' && !msg.childTrees.some((c) => c.name === panelScope())) {
      changePanelScope('local');
    }
    const firstWelcome = shownSession() === null;
    const otherSession = !firstWelcome && msg.session.id !== shownSession();
    if (otherSession) {
      clearMcpl();
      if (sidebarTab() === 'mcp') refreshMcpl();
      closePanel();
      dropSessionRows();
    }
    if (msg.session.id !== shownSession()) dropWhatWasPrepared();
    setShownSession(msg.session.id);
    // The provider-wait rows were dropped with the last session's, or (the
    // first welcome) none was planned yet, as a read answered before it may
    // be another session's: read the waits that hold this one's agents now.
    if (otherSession || firstWelcome) refreshLocalUpdate();
    const key = `${msg.session.id}/${msg.branch.id}`;
    const next = joinNewest(parent.rows, key === welcomeKey ? parent.history() : null, msg.messages.map(entryToMessage), msg.history);
    parent.show(next.rows, next.history, next.joined);
    welcomeKey = key;
    applyFleet(msg.fleet ?? [], socketLost);
    socketLost = false;
  };

  const appendStreamPaneToken = (text: string): void => {
    streamTokenBuffer += text;
    const newlineIdx = streamTokenBuffer.lastIndexOf('\n');
    if (newlineIdx < 0) return;
    const completed = streamTokenBuffer.slice(0, newlineIdx);
    streamTokenBuffer = streamTokenBuffer.slice(newlineIdx + 1);
    if (completed) {
      const lines = completed.split('\n').filter(s => s.length > 0);
      setStreamLines((prev) => withStreamLines(prev, lines.map(s => ({
        id: streamLineId(),
        kind: 'token' as const,
        text: s,
        color: 'text-cyan-200',
      }))));
    }
  };

  const flushStreamBuffer = (): void => {
    if (streamTokenBuffer.length === 0) return;
    const text = streamTokenBuffer;
    streamTokenBuffer = '';
    setStreamLines((prev) => withStreamLines(prev, [{
      id: streamLineId(),
      kind: 'token' as const,
      text,
      color: 'text-cyan-200',
    }]));
  };

  const teardownPeek = (): void => {
    const node = focusedNode();
    if (node && panelMode() === 'stream' && node.streamSource.kind === 'peek') {
      wire.send({ type: 'subscribe-peek', scope: node.streamSource.scope, active: false });
    }
  };

  const closePanel = (): void => {
    teardownPeek();
    setFocusedId(null);
    setFocusedNode(null);
    setPanelMode(null);
    setStreamLines([]);
    streamTokenBuffer = '';
  };

  const openStream = (node: UiNode): void => {
    if (node.streamSource.kind === 'none') return;
    if (focusedId() === node.id && panelMode() === 'stream') {
      closePanel();
      return;
    }
    teardownPeek();
    setFocusedId(node.id);
    setFocusedNode(node);
    setPanelMode('stream');
    setStreamLines([]);
    streamTokenBuffer = '';
    if (node.streamSource.kind === 'peek') {
      wire.send({ type: 'subscribe-peek', scope: node.streamSource.scope, active: true });
    } else if (node.streamSource.kind === 'child-event-all') {
      const buf = childEventBuffers.get(node.streamSource.childName);
      if (buf) for (const ev of buf) ingestStreamEvent(ev);
    } else if (node.streamSource.kind === 'child-event-agent') {
      const buf = childEventBuffers.get(node.streamSource.childName);
      if (buf) {
        for (const ev of buf) {
          if ((ev as { agentName?: string }).agentName === node.streamSource.agentName) {
            ingestStreamEvent(ev);
          }
        }
      }
    }
  };

  /** Open the chat of the child that `node` stands for: the child itself, or
   *  the agent that its chat is with. */
  const openNodeChat = (node: UiNode): boolean => {
    const src = node.streamSource;
    if (src.kind !== 'child-event-all' && src.kind !== 'child-event-agent') return false;
    const chat = childChat(src.childName);
    if (!chat || (src.kind === 'child-event-agent' && src.agentName !== chat.state()?.agent)) return false;
    batch(() => {
      openChat(chat.name);
      setMobilePane('main');
    });
    return true;
  };

  const openUsage = (node: UiNode): void => {
    if (focusedId() === node.id && panelMode() === 'usage') {
      closePanel();
      return;
    }
    teardownPeek();
    setFocusedId(node.id);
    setFocusedNode(node);
    setPanelMode('usage');
    setStreamLines([]);
    streamTokenBuffer = '';
  };

  const openBranches = (): void => {
    if (panelMode() === 'branches') {
      closePanel();
      return;
    }
    teardownPeek();
    setFocusedId(null);
    setFocusedNode(null);
    setPanelMode('branches');
    setStreamLines([]);
    streamTokenBuffer = '';
    refreshBranches();
  };

  const toggleExpand = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const cancelSubagent = (name: string, childName?: string): void => {
    wire.send({ type: 'cancel-subagent', name, ...(childName ? { childName } : { sessionId: shownSession() ?? '' }) });
  };

  const fleetStop = (name: string): void => {
    wire.send({ type: 'fleet-stop', name });
  };

  const fleetRestart = (name: string): void => {
    wire.send({ type: 'fleet-restart', name });
  };

  const stopFocusedNode = (): void => {
    const node = focusedNode();
    if (!node) return;
    const src = node.streamSource;
    if (src.kind === 'peek') cancelSubagent(src.scope);
    else if (src.kind === 'child-event-all') fleetStop(src.childName);
    else if (src.kind === 'child-event-agent') {
      if (node.kind === 'subagent') cancelSubagent(src.agentName, src.childName);
      else fleetStop(src.childName);
    }
  };

  const canStopFocused = (): boolean => {
    const node = focusedNode();
    if (!node) return false;
    const src = node.streamSource;
    if (src.kind === 'peek') {
      return node.agent?.status === 'running';
    }
    return src.kind === 'child-event-all' || src.kind === 'child-event-agent';
  };

  const autoExpandNewFleetChildren = (): void => {
    const roots = treeStore.build();
    const visit = (node: UiNode): void => {
      if (node.kind === 'fleet-child' && !seenAutoExpand.has(node.id)) {
        seenAutoExpand.add(node.id);
        setExpanded((prev) => {
          const next = new Set(prev);
          next.add(node.id);
          return next;
        });
      }
      for (const c of node.children) visit(c);
    };
    for (const r of roots) visit(r);
  };

  // The frames a closed socket missed can have moved the window the panels
  // show: the next socket's welcome reads them again (WindowFrames).
  createEffect(() => {
    if (wire.status() === 'reconnecting') windowFrames.disconnected();
    socketLost ||= wire.status() === 'reconnecting';
  });

  onMount(() => {
    const detach = wire.onMessage((msg) => {
      if (treesShown()) treeStore.ingest(msg);
      autoExpandNewFleetChildren();
      if (msg.type === 'child-event') {
        recordChildEvent(msg.childName, msg.event);
      }
      handleStreamMessage(msg);
      if (takeForChild(msg)) return;
      handleServerMessage(msg, wire, {
        applyWelcome,
        applyAppended: parent.store,
        applyHistoryPage: (page) => parent.takePage(page, page.sessionId === shownSession()),
        appendMessage: parent.append,
        setUsage,
        setPerAgentCost,
        setCallLedger,
        ...parent.live,
        openQuitConfirm: (children) => setQuitConfirm(children),
        currentScope: panelScope,
        setLessons: (loaded, moduleLoaded, list) => {
          setLessonsLoaded(loaded);
          setLessonsModuleLoaded(moduleLoaded);
          setLessons(list);
        },
        setMcpl: (configPath, servers, live, toolClasses) => {
          setMcplLoaded(true);
          setMcplConfigPath(configPath);
          setMcplServers(servers);
          setMcplLive(live);
          setMcplToolClasses(toolClasses);
        },
        setSettings: (state) => {
          if (!isChildScope(panelScope()) && state.sessionId !== shownSession()) return;
          const before = shownPanels();
          setSettingsLoaded(true);
          setSettingsState(state);
          windowFrames.named(before, shownPanels(), { readPanels: readWindowPanels });
        },
        setPins: (state) => {
          if (!isChildScope(panelScope()) && state.sessionId !== shownSession()) return;
          const before = shownPanels();
          setPinsLoaded(true);
          setPinsState(state);
          windowFrames.named(before, shownPanels(), { readPanels: readWindowPanels });
        },
        setMounts: (loaded, moduleLoaded, list) => {
          setMountsLoaded(loaded);
          setWorkspaceModuleLoaded(moduleLoaded);
          setMounts(list);
        },
        setMountTree: (mountName, entries) => {
          setTreesByMount(prev => {
            const next = new Map(prev);
            next.set(mountName, entries);
            return next;
          });
        },
        setOpenFile: (file) => {
          setOpenFile(file);
          setFileLoading(false);
        },
        onOpsAlert: applyOpsAlertTrace,
        onCredentialState: (state, scope) => applyCredentialState(state, scope),
        setBranchesList: (list, currentId) => {
          setBranches(list);
          setBranchesCurrentId(currentId);
          setBranchesLoading(false);
        },
        onBranchChanged: (branch) => {
          setWelcome((w) => (w ? { ...w, branch } : w));
          if (panelMode() === 'branches') refreshBranches();
        },
        setHostMode: (hm) => { if (hm) onHostMode(hm); else setHostMode(null); },
        requestHostMode: () => { if (features().has('quiesce')) wire.send({ type: 'request-host-mode' }); },
        onTurnSettled: () => {
          if (features().has('quiesce') && hostMode()?.mode === 'quiescing') wire.send({ type: 'request-host-mode' });
        },
        conversationAgent: () => conversationAgentOf(welcome()),
        onSurgeryResult,
        setOperatorLog: (entries, path) => { setOpLog(entries); setOpLogPath(path); setOpLogLoading(false); },
        onOperatorAction: () => { if (panelMode() === 'branches') refreshOpLog(); },
        onCommandAnswer: refreshLocalUpdate,
        answersEarlierSession: (corrId) => latestReleases.answersEarlierSession(corrId),
        shownPanels,
        readPanels: readWindowPanels,
        askPanelsAgent: () => { refreshPins(); refreshSettings(); },
        applyUndoneMarks,
      });
    });
    onCleanup(() => {
      detach();
      wire.close();
      for (const chat of childChats()) chat.dispose();
    });

    void loadHealth();
    const healthTimer = window.setInterval(() => {
      void loadHealth();
      if (panelScope() !== 'local') void reconcileLocalAlerts();
    }, 15_000);
    onCleanup(() => window.clearInterval(healthTimer));
  });

  const handleStreamMessage = (msg: WebUiServerMessage): void => {
    if (panelMode() !== 'stream') return;
    const node = focusedNode();
    if (!node) return;
    const event = streamEventFor(node.streamSource, msg as Parameters<typeof streamEventFor>[1]);
    if (event) ingestStreamEvent(event);
  };

  const ingestStreamEvent = (event: { type: string; [k: string]: unknown }): void => {
    if ((event.type === 'inference:tokens' || event.type === 'tokens') && typeof event.content === 'string') {
      appendStreamPaneToken(event.content);
      return;
    }
    flushStreamBuffer();
    const line = formatStreamEvent(event);
    if (line) setStreamLines((prev) => withStreamLines(prev, [line]));
  };

  const submit = (): void => {
    const text = draft().trim();
    if (!text) return;
    if (text === '/clear' || text.startsWith('/clear ')) {
      setDraft('');
      parent.follow();
      setMessages(produce((arr) => { arr.length = 0; }));
      setStreamLines([]);
      return;
    }
    // Where the host notes an @child message, the note is its only row.
    const note = isObserver() ? undefined : childChat(parseRoute(text)?.childName)?.noted();
    const { frame, row } = operatorFrame(text, note);
    if (!sendFromComposer(wire, { setDraft, setUnsent }, text, frame)) return;
    // Who sends is taken to what they sent and to its answer.
    parent.follow();
    if (row === null) return;
    setMessages(produce((arr) => arr.push({ id: nextMessageId(), participant: 'user', text: row, timestamp: Date.now() })));
  };

  const submitToChild = (child: ChildChat): void => {
    const text = child.draft().trim();
    if (!text || blocked() !== undefined) return;
    if (/^\/\s*(q|quit)(\s|$)/.test(text)
      && !window.confirm(`/quit ends ${child.name}: a reply under way is cut. Its chat is kept, and its tab can start it again. End it?`)) return;
    child.setDraft('');
    child.follow();
    child.say(text);
  };

  const submitShown = (): void => {
    const child = shownChild();
    if (child) submitToChild(child);
    else submit();
  };

  /** The child that what's in the message box would go to. */
  const writesTo = (): ChildChat | undefined => shownChild() ?? childChat(parseRoute(draft())?.childName);

  /** Why the shown child can't be written to now. */
  const blocked = (): string | undefined => {
    const child = shownChild();
    if (!child || (!isObserver() && wire.fullAuthority() && child.takes())) return undefined;
    return isObserver() ? 'This page is read-only'
      : !wire.fullAuthority() ? 'Not connected to the host'
      : child.state() ? `${child.name} isn't running`
      : `${child.name} isn't in the fleet any more`;
  };

  const openChildEvents = (name: string): void => {
    const node = fleetNode(treeStore.build(), name);
    if (node) openStream(node);
  };

  const interrupt = (): void => {
    wire.send({ type: 'interrupt' });
  };

  const respondQuit = (action: 'kill-children' | 'detach' | 'cancel'): void => {
    wire.send({ type: 'quit-confirm', action });
    setQuitConfirm(null);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitShown();
    }
  };

  return (
    <div class="flex flex-col h-dvh">
      <Header
        welcome={welcome()}
        usage={usage()}
        quota={quota()}
        status={wire.status()}
        branchPanelOpen={panelMode() === 'branches'}
        onBranchClick={openBranches}
        hostMode={features().has('quiesce') ? hostMode() : null}
        hostModeBusy={hostModeBusy()}
        hostModeReadOnly={!canQuiesce()}
        onQuiesce={quiesceHost}
        onResume={resumeHost}
      />
      <Lightbox />
      <Show when={surgery()}>
        {(req) => (
          <SurgeryDialog
            request={req()}
            pending={surgeryPending()}
            result={surgeryResult()}
            canQuiesce={canQuiesce()}
            hostMode={hostMode()}
            onConfirm={confirmSurgery}
            onQuiesceAndRetry={quiesceAndRetry}
            onClose={closeSurgery}
          />
        )}
      </Show>
      <ReconnectBanner status={wire.status()} />
      <OpsAlertStrip
        alerts={withReleaseGated(shownAlerts(), wire.fullAuthority())}
        onDismiss={(key) => markOpsAlert(key, true)}
        onAction={(alert, id) => {
          const release = providerWaitRelease(alert, id);
          if (release) releaseProviderWait(release, releasesUnreadableRecordsHold(id));
          else runCredentialAction(id, alert.scope ?? 'local');
        }}
      />
      <UpdateBanner
        status={localUpdate()}
        dismissed={dismissedUpdate()}
        onDismiss={(line) => setDismissedUpdate(line)}
        onWay={isObserver() ? undefined : runUpdateWay}
      />
      <Show when={!isObserver() && updateDialog() !== null && localUpdate()}>
        {(status) => (
          <UpdateDialog
            kind={updateDialog()!}
            status={status()}
            onWay={sendUpdateWay}
            onClose={() => setUpdateDialog(null)}
          />
        )}
      </Show>
      <Show when={wire.observerState() === 'observer' && wire.observer()}>
        {(info) => (
          <div class="bg-violet-950/60 border-b border-violet-900 px-4 py-1.5 text-xs text-violet-200 flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-violet-500" />
            <span>
              Observing as <span class="font-semibold">{info().label}</span> — read-only, scopes:{' '}
              <code class="font-mono">{info().scopes.join(', ')}</code>. Content outside your scopes is elided.
            </span>
          </div>
        )}
      </Show>
      <Show when={wire.observerState() === 'denied' || wire.observerState() === 'unavailable'}>
        <ObserverGateScreen state={wire.observerState() as 'denied' | 'unavailable'} />
      </Show>
      <Show when={protoMismatch() !== null}>
        <div class="bg-amber-950/60 border-b border-amber-900 px-4 py-1.5 text-xs text-amber-200 flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-amber-500" />
          <span>
            Protocol mismatch — server speaks v{protoMismatch()}, this bundle expects v{WEB_PROTOCOL_VERSION}.
            Reload the page. If this is still shown and the host runs from a clone, rebuild the SPA (<code class="font-mono">bun run build:web</code>) and reload. If it's still shown, restart the host and reload.
          </span>
        </div>
      </Show>
      <Show when={quitConfirm()}>
        {(list) => (
          <QuitConfirmModal
            childNames={list()}
            onAction={respondQuit}
          />
        )}
      </Show>
      <FileViewerModal
        file={openFile()}
        loading={fileLoading()}
        onClose={() => { setOpenFile(null); setFileLoading(false); }}
      />

      <div class="md:hidden flex border-b border-neutral-800 bg-neutral-900 text-xs font-mono">
        <button type="button" aria-pressed={mobilePane() === 'main'} class={`flex-1 py-2 ${mobilePane() === 'main' ? 'text-neutral-100 border-b-2 border-cyan-600' : 'text-neutral-500'}`} onClick={() => setMobilePane('main')}>Chat / Context</button>
        <button type="button" aria-pressed={mobilePane() === 'side'} class={`flex-1 py-2 ${mobilePane() === 'side' ? 'text-neutral-100 border-b-2 border-cyan-600' : 'text-neutral-500'}`} onClick={() => setMobilePane('side')}>Panels</button>
      </div>
      <div class="flex flex-1 min-h-0">
        <main class={`flex-1 flex-col min-w-0 md:flex ${mobilePane() === 'main' ? 'flex' : 'hidden'}`}>
          <ViewTabs
            view={mainView()}
            parent={parent}
            parentName={parentName()}
            chat={shownChildName()}
            childChats={childChats()}
            dry={dryContext() !== null}
            onChat={openChat}
            onView={showView}
            onClose={closeChat}
          />
          <div class="relative flex-1 min-h-0">
            <ChatPane
              chat={parent}
              actions={{
                canRollback: canRollback(),
                canSuppress: canSuppress(),
                selecting: selecting(),
                selected: selected(),
                onRollback: (id) => beginRollback(id),
                onSelect: (id) => (selecting() ? toggleSelected(id) : startSelecting(id)),
              }}
              empty={
                <div class="text-neutral-500 text-sm italic">
                  Connected. Type a message or /help to begin.
                </div>
              }
            >
              <Show when={selecting()}>
                <SelectionBar count={selected().size} onSuppress={beginSuppressSelected} onClear={clearSelection} />
              </Show>
            </ChatPane>
            <For each={childChats().filter((c) => c.opened())}>{(child) => (
              <div class={`absolute inset-0 flex flex-col ${child.active() ? '' : 'invisible'}`}>
                <ChildBar
                  child={child}
                  readOnly={isObserver()}
                  onStart={() => child.restart()}
                  onEvents={treesShown() && child.state() ? () => openChildEvents(child.name) : undefined}
                />
                <div class="relative flex-1 min-h-0">
                  <ChatPane chat={child} scope={child.name} empty={<ChildEmpty child={child} />} />
                </div>
              </div>
            )}</For>
            <Show when={mainView() !== 'chat'}>
              <div class="absolute inset-0 overflow-y-auto px-4 py-3 space-y-3">
                <Show when={mainView() === 'dry'}>
                  <DryContext data={dryContext()} onClose={() => { setDryContext(null); showView('chat'); }} />
                </Show>
                <Show when={mainView() === 'context'}>
                  <ContextDocument
                    scope={panelScope()}
                    session={shownSession()}
                    refreshKey={windowEpoch()}
                    canRollback={canRollback() && panelScope() === 'local'}
                    onRollback={(id, preview, chosenIn) => beginRollback(id, preview, chosenIn)}
                  />
                </Show>
              </div>
            </Show>
          </div>

          <div class="border-t border-neutral-800 px-4 py-3 bg-neutral-950 relative">
            <CommandSuggestions
              draft={shownBox().draft()}
              onPick={(cmd) => shownBox().setDraft(cmd + ' ')}
            />
            <Show when={!shownChild() && unsentNote(wire, unsent(), draft())}>
              {(note) => <div role="status" class="mb-2 text-xs text-amber-300">{note()}</div>}
            </Show>
            <div class="flex gap-2">
              <textarea
                class="flex-1 bg-neutral-900 text-neutral-100 border border-neutral-800 rounded px-3 py-2 resize-none focus:outline-none focus:ring-1 focus:ring-neutral-600 font-mono text-base md:text-sm"
                rows="2"
                placeholder={blocked() ?? (shownChild() ? `Message ${shownChildName()}, or /help` : 'Type a message, /help, or @childname')}
                value={shownBox().draft()}
                onInput={(e) => shownBox().setDraft(e.currentTarget.value)}
                onKeyDown={onKey}
              />
              <div class="flex flex-col gap-1">
                <button
                  type="button"
                  class="px-4 py-1.5 bg-neutral-800 hover:bg-neutral-700 rounded text-sm disabled:opacity-40"
                  disabled={blocked() !== undefined}
                  onClick={submitShown}
                >
                  Send
                </button>
                <Show when={!shownChild()}>
                  <button
                    type="button"
                    class="px-4 py-1.5 bg-rose-900/40 hover:bg-rose-900/60 text-rose-200 rounded text-xs font-mono"
                    onClick={interrupt}
                    title="Cancel any in-flight inference (Esc parity)"
                  >
                    Stop
                  </button>
                </Show>
              </div>
            </div>
            <Show when={!isObserver() && writesTo()} keyed>
              {(child) => <NoteChoice child={child} parentName={parentName()} disabled={!wire.fullAuthority()} />}
            </Show>
          </div>
        </main>

        <Show when={focusedNode() && panelMode() === 'stream'}>
          {(_) => {
            const node = focusedNode()!;
            return (
              <StreamPanel
                label={node.label}
                scopeHint={streamHint(node.streamSource)}
                lines={streamLines()}
                onClose={closePanel}
                onStop={stopFocusedNode}
                canStop={canStopFocused()}
              />
            );
          }}
        </Show>
        <Show when={focusedNode() && panelMode() === 'usage'}>
          {(_) => (
            <UsagePanel
              node={focusedNode()!}
              sessionUsage={usage()}
              perAgentCost={perAgentCost()}
              callLedger={callLedger()}
              quota={usageQuotaScope() === null ? quota() : focusedQuota()}
              onClose={closePanel}
            />
          )}
        </Show>
        <Show when={panelMode() === 'branches'}>
          <BranchPanel
            branches={branches()}
            currentId={branchesCurrentId() ?? welcome()?.branch.id ?? null}
            loading={branchesLoading()}
            readOnly={wire.observerState() === 'observer'}
            onCheckout={checkoutBranch}
            onRefresh={() => { refreshBranches(); refreshOpLog(); }}
            onClose={closePanel}
            operatorLog={features().has('operator-log') ? opLog() : null}
            operatorLogPath={opLogPath()}
            operatorLogLoading={opLogLoading()}
            onRefreshLog={refreshOpLog}
          />
        </Show>
        <aside class={`w-full md:w-96 xl:w-[30rem] md:border-l border-neutral-800 bg-neutral-950 shrink-0 flex-col md:flex ${mobilePane() === 'side' ? 'flex' : 'hidden'}`}>
          <SidebarTabs
            current={sidebarTab()}
            onSelect={(tab) => {
              setSidebarTab(tab);
              if (tab === 'lessons' && !lessonsLoaded()) refreshLessons();
              if (tab === 'mcp' && !mcplLoaded()) refreshMcpl();
              if (tab === 'files' && !mountsLoaded()) refreshMounts();
              if (tab === 'settings' && !settingsLoaded()) refreshSettings();
              if (tab === 'pins' && !pinsLoaded()) refreshPins();
            }}
          />
          <ScopeBar
            scopes={availableScopes()}
            scope={panelScope()}
            onChange={changePanelScope}
          />
          <div class="flex-1 min-h-0">
            <Show when={sidebarTab() === 'tree' && !treesShown() && wire.observer() !== null}>
              <div class="p-4 text-xs text-neutral-500">
                The agent tree shows for a grant with every scope but debug ({AGENT_TREE_SCOPES.join(', ')}).
              </div>
            </Show>
            <Show when={sidebarTab() === 'tree' && treesShown()}>
              <TreeSidebar
                roots={treeStore.build()}
                selectedId={focusedId()}
                expanded={expanded()}
                onToggleExpand={toggleExpand}
                onOpenChat={openNodeChat}
                onSelectStream={openStream}
                onSelectUsage={openUsage}
                onCancelSubagent={cancelSubagent}
                onFleetStop={fleetStop}
                onFleetRestart={fleetRestart}
              />
            </Show>
            <Show when={sidebarTab() === 'lessons'}>
              <LessonsPanel
                loaded={lessonsLoaded()}
                moduleLoaded={lessonsModuleLoaded()}
                lessons={lessons()}
                onRefresh={refreshLessons}
              />
            </Show>
            <Show when={sidebarTab() === 'mcp'}>
              <McplPanel
                loaded={mcplLoaded()}
                configPath={mcplConfigPath()}
                servers={mcplServers()}
                live={mcplLive()}
                toolClasses={mcplToolClasses()}
                readOnly={panelScope() !== 'local'}
                onRefresh={refreshMcpl}
                onAdd={(input) => wire.send({ type: 'mcpl-add', ...input })}
                onRemove={(id) => wire.send({ type: 'mcpl-remove', id })}
                onSetEnv={(id, env) => wire.send({ type: 'mcpl-set-env', id, env })}
              />
            </Show>
            <Show when={sidebarTab() === 'settings' ? panelKey() : null} keyed>
              {(_shown) => (
                <SettingsPanel
                  loaded={settingsLoaded()}
                  state={settingsState()}
                  scope={panelScope()}
                  onRefresh={refreshSettings}
                  onApply={(patch) => wire.send({ type: 'settings-update', scope: panelScope(), ...stampFor(panelScope(), settingsState()?.sessionId), ...patch })}
                  onReset={(keys, persist) =>
                    wire.send({ type: 'settings-reset', scope: panelScope(), ...stampFor(panelScope(), settingsState()?.sessionId), ...(keys ? { keys } : {}), persist })}
                  onCancelTransition={() => wire.send({ type: 'settings-cancel-transition', scope: panelScope(), ...stampFor(panelScope(), settingsState()?.sessionId) })}
                  onDryContext={(ctx) => batch(() => { setDryContext(ctx as DryContextData); showView('dry'); setMobilePane('main'); })}
                />
              )}
            </Show>
            <Show when={sidebarTab() === 'pins' ? panelKey() : null} keyed>
              {(_shown) => (
                <PinsPanel
                  loaded={pinsLoaded()}
                  state={pinsState()}
                  agent={pinsState()?.agent}
                  // The server's list for every scope: it leaves out the rows
                  // a pin on would hold nothing (an undone row, another
                  // resident's; on a legacy window, which reads no stamp, the
                  // rows the resident's view leaves out instead: held
                  // traffic, suppressed rows, another agent's stored
                  // injections), which the transcript doesn't tell apart.
                  // Locally, a row the transcript has loaded is filtered on
                  // its whole text (withLoadedText).
                  candidates={pinCandidates()}
                  onRefresh={refreshPins}
                  onAdd={(input) => wire.send({ type: 'pin-add', scope: panelScope(), ...stampFor(panelScope(), pinsState()?.sessionId), ...input })}
                  onRemove={(pinId) => wire.send({ type: 'pin-remove', scope: panelScope(), ...stampFor(panelScope(), pinsState()?.sessionId), pinId })}
                />
              )}
            </Show>
            <Show when={sidebarTab() === 'files'}>
              <FilesPanel
                loaded={mountsLoaded()}
                moduleLoaded={workspaceModuleLoaded()}
                mounts={mounts()}
                treesByMount={treesByMount()}
                expandedMounts={expandedMounts()}
                onRefreshMounts={refreshMounts}
                onExpandMount={expandMount}
                onCollapseMount={collapseMount}
                onOpenFile={requestFile}
              />
            </Show>
            <Show when={sidebarTab() === 'context'}>
              <ContextPanel scope={panelScope()} refreshKey={windowEpoch()} />
            </Show>
            <Show when={sidebarTab() === 'health'}>
              <HealthPanel
                health={health()}
                error={healthErr()}
                dismissedAlerts={panelScope() === 'local' ? dismissedAlerts() : []}
                onShowAlert={(key) => markOpsAlert(key, false)}
                ledger={callLedger()?.rows}
                onRefresh={() => void loadHealth(true)}
                credential={credentialForScope()}
                onCredentialAction={(id) => runCredentialAction(id, panelScope())}
                update={panelScope() === 'local' ? localUpdate() : null}
                onUpdateWay={isObserver() ? undefined : runUpdateWay}
              />
            </Show>
          </div>
          <RecipePane welcome={welcome()} scope={panelScope()} />
        </aside>
      </div>
    </div>
  );
}

function fleetNode(nodes: UiNode[], childName: string): UiNode | undefined {
  for (const node of nodes) {
    if (node.streamSource.kind === 'child-event-all' && node.streamSource.childName === childName) return node;
    const found = fleetNode(node.children, childName);
    if (found) return found;
  }
  return undefined;
}

function streamHint(src: StreamSource): string | undefined {
  switch (src.kind) {
    case 'peek': return 'subagent';
    case 'trace-agent': return 'agent';
    case 'child-event-all': return 'fleet child';
    case 'child-event-agent': return `agent in ${src.childName}`;
    default: return undefined;
  }
}

interface HandlerHooks {
  applyWelcome: (w: WelcomeMessage) => void;
  applyAppended: (entry: WelcomeMessageEntry) => void;
  applyHistoryPage: (msg: HistoryPageMessage) => void;
  appendMessage: (msg: Omit<Message, 'id'>) => void;
  setUsage: (u: TokenUsage) => void;
  setPerAgentCost: (c: PerAgentCost[]) => void;
  setCallLedger: (ledger: CallLedgerSnapshot | null) => void;
  appendStreamToken: (token: string, blockType?: string) => void;
  appendToolUseBlocks: (calls: Array<{ id: string; name: string; input?: unknown }>) => void;
  updateToolStatus: (callId: string, status: 'done' | 'failed', durationMs?: number) => void;
  handleContentBlock: (phase: string) => void;
  finishStream: () => void;
  openQuitConfirm: (children: string[]) => void;
  currentScope: () => string;
  setLessons: (loaded: boolean, moduleLoaded: boolean, lessons: LessonRow[]) => void;
  setMcpl: (configPath: string, servers: McplServerRow[], live: McplLiveRow[], toolClasses?: ToolClassRow[]) => void;
  setSettings: (state: SettingsState) => void;
  onCredentialState: (state: CredentialInfo, scope: string) => void;
  setPins: (state: PinsState) => void;
  setMounts: (loaded: boolean, moduleLoaded: boolean, mounts: Mount[]) => void;
  setMountTree: (mount: string, entries: FlatEntry[]) => void;
  setOpenFile: (file: FileViewer) => void;
  onOpsAlert: (event: { [k: string]: unknown }) => void;
  setBranchesList: (branches: BranchRow[], currentId: string) => void;
  /** React to a server-side branch switch (checkout, restore, branchto, a rollback). */
  onBranchChanged: (branch: { id: string; name: string }) => void;
  setHostMode: (hostMode: HostModeSnapshot | null) => void;
  requestHostMode: () => void;
  onTurnSettled: () => void;
  conversationAgent: () => string | undefined;
  onSurgeryResult: (result: SurgeryResultMessage) => void;
  setOperatorLog: (entries: OperatorLogEntryWire[], path?: string) => void;
  onOperatorAction: () => void;
  onCommandAnswer: () => void;
  /** Whether a reply answers a Release clicked before the page last showed
   *  another session: the chat leaves it out, as the strip dropped that
   *  session's rows. */
  answersEarlierSession: (corrId: string | undefined) => boolean;
  /** The panels' scope and the agent they answer for (WindowFrames). */
  shownPanels: () => ShownPanels;
  /** An undo, a redo or a shed on the shown agent's window: the panels built from it read again. */
  readPanels: () => void;
  /** A fleet child's other agent moved its window: ask which agent its panels answer for. */
  askPanelsAgent: () => void;
  /** Apply an undone-marks frame to the transcript. */
  applyUndoneMarks: (marks: UndoneMarksMessage) => void;
}

function staleScope(msgScope: string | undefined, current: string): boolean {
  return msgScope !== undefined && msgScope !== current;
}

const windowFrames = new WindowFrames();

function handleServerMessage(
  msg: WebUiServerMessage,
  _wire: WireClient,
  hooks: HandlerHooks,
): void {
  windowFrames.take(msg as unknown as { type: string; [k: string]: unknown }, hooks.shownPanels(), hooks);
  switch (msg.type) {
    case 'welcome': {
      hooks.applyWelcome(msg);
      hooks.setUsage(msg.usage);
      hooks.setPerAgentCost(msg.perAgentCost ?? []);
      hooks.setCallLedger(msg.callLedger ?? null);
      hooks.setHostMode(msg.hostMode ?? null);
      return;
    }
    case 'host-mode':
      hooks.setHostMode(msg.hostMode);
      return;
    case 'surgery-result':
      hooks.onSurgeryResult(msg);
      return;
    case 'operator-log':
      hooks.setOperatorLog(msg.entries, msg.path);
      return;
    case 'message-appended':
      hooks.applyAppended(msg.entry);
      return;
    case 'history-page':
      hooks.applyHistoryPage(msg);
      return;
    case 'usage':
      hooks.setUsage(msg.usage);
      if (msg.perAgentCost) hooks.setPerAgentCost(msg.perAgentCost);
      return;
    case 'call-ledger':
      hooks.setCallLedger(msg.ledger);
      return;
    case 'trace':
      if (typeof msg.event.type === 'string') applyTrace(msg.event, hooks, hooks.conversationAgent());
      return;
    case 'stream-ended':
      applyStreamEnded(msg.agentName, hooks, hooks.conversationAgent());
      return;
    case 'command-result': {
      if (hooks.answersEarlierSession(msg.corrId)) return;
      hooks.appendMessage(commandRow(msg.lines));
      hooks.onCommandAnswer();
      return;
    }
    case 'branch-changed':
      hooks.onBranchChanged(msg.branch);
      return;
    case 'undone-marks':
      // windowFrames took it, above.
      return;
    case 'branches-list':
      hooks.setBranchesList(msg.branches, msg.currentId);
      return;
    case 'session-changed':
    case 'host-detached':
      return;
    case 'inbound-trigger': {
      hooks.appendMessage({
        participant: 'trigger',
        text: msg.text,
        timestamp: msg.timestamp,
        trigger: {
          origin: msg.origin,
          source: msg.source,
          author: msg.author,
          triggered: msg.triggered,
        },
      });
      return;
    }
    case 'quit-confirm-required':
      hooks.openQuitConfirm(msg.children);
      return;
    case 'lessons-list':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setLessons(true, msg.loaded, msg.lessons);
      return;
    case 'mcpl-list':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setMcpl(msg.configPath, msg.servers, msg.live ?? [], msg.toolClasses);
      return;
    case 'settings-state':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setSettings(msg as unknown as SettingsState);
      return;
    case 'credential-state':
      hooks.onCredentialState(msg as unknown as CredentialInfo, msg.scope ?? 'local');
      return;
    case 'pins-list':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setPins(msg as unknown as PinsState);
      return;
    case 'workspace-mounts':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setMounts(true, msg.loaded, msg.mounts);
      return;
    case 'workspace-tree':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setMountTree(msg.mount, msg.entries);
      return;
    case 'workspace-file':
      if (staleScope(msg.scope, hooks.currentScope())) return;
      hooks.setOpenFile(msg);
      return;
    case 'error':
      console.warn('[server error]', msg.message);
      if (hooks.answersEarlierSession(msg.corrId)) return;
      hooks.appendMessage({
        participant: 'system',
        text: `Error: ${msg.message}`,
      });
      return;
    default:
      return;
  }
}

function Header(props: {
  welcome: WelcomeMessage | null;
  usage: TokenUsage;
  quota: QuotaSnapshotData | null;
  status: string;
  branchPanelOpen: boolean;
  onBranchClick(): void;
  hostMode: HostModeSnapshot | null;
  hostModeBusy: boolean;
  hostModeReadOnly: boolean;
  onQuiesce(reason: string): void;
  onResume(): void;
}) {
  const fmt = (n: number): string => {
    if (n < 1000) return String(n);
    if (n < 1_000_000) return (n / 1000).toFixed(1) + 'k';
    return (n / 1_000_000).toFixed(2) + 'M';
  };

  const statusColor = (): string => {
    switch (props.status) {
      case 'open': return 'bg-emerald-500';
      case 'connecting':
      case 'reconnecting': return 'bg-amber-500';
      default: return 'bg-rose-500';
    }
  };

  return (
    <div class="border-b border-neutral-800 bg-neutral-950 px-4 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <div class={`w-2 h-2 shrink-0 rounded-full ${statusColor()}`} title={props.status} />
      <div class="font-semibold text-neutral-200 min-w-0 max-w-[calc(100%-1.25rem)] truncate">
        {props.welcome?.recipe.name ?? 'connectome-host'}
      </div>
      <Show when={props.welcome?.session.name}>
        <div class="text-neutral-500 min-w-0 truncate">
          · {props.welcome!.session.name}
        </div>
      </Show>
      <Show when={props.welcome?.branch.name}>
        <button
          type="button"
          class={`text-xs font-mono px-1.5 py-0.5 rounded ${
            props.welcome!.branch.name !== 'main'
              ? 'text-amber-400 bg-amber-950/30 hover:bg-amber-950/60'
              : 'text-neutral-400 bg-neutral-900 hover:bg-neutral-800'
          } ${props.branchPanelOpen ? 'ring-1 ring-cyan-800' : ''}`}
          title="Chronicle branches — click to browse lineage"
          onClick={() => props.onBranchClick()}
        >
          ⑂ {props.welcome!.branch.name}
        </button>
      </Show>
      <Show when={props.hostMode}>
        <HostModeToggle
          hostMode={props.hostMode}
          busy={props.hostModeBusy}
          readOnly={props.hostModeReadOnly}
          onQuiesce={props.onQuiesce}
          onResume={props.onResume}
        />
      </Show>
      <div class="ml-auto text-xs font-mono text-neutral-500">
        {fmt(props.usage.input)} in
        <span class="ml-2">{fmt(props.usage.output)} out</span>
        <Show when={props.usage.cacheRead > 0}>
          <span class="ml-2">{fmt(props.usage.cacheRead)} cache</span>
        </Show>
        <Show when={props.quota?.subscription && props.quota.windows.length > 0}>
          <span
            class={`ml-3 ${quotaTone(props.quota!)} ${quotaOld(props.quota!) ? 'opacity-60' : ''}`}
            title={quotaTitle(props.quota!)}
          >
            {quotaReadout(props.quota!)}
          </span>
        </Show>
        <Show when={props.quota?.missing}>
          {(missing) => (
            <span class="ml-3" title={quotaMissingWhy(missing())}>{quotaMissingText(missing())}</span>
          )}
        </Show>
        <Show when={quotaUnreadable(props.quota ?? null)}>
          <span class="ml-3 text-amber-400" title={`Subscription quota unreadable${props.quota!.error ? `: ${props.quota!.error}` : ''}`}>
            quota: unreadable
          </span>
        </Show>
        <Show when={!props.quota?.subscription && props.usage.cost && props.usage.cost.total > 0}>
          <span
            class="ml-3 text-emerald-300"
            title={`Estimated cost (${props.usage.cost!.currency})`}
          >
            ${props.usage.cost!.total.toFixed(props.usage.cost!.total < 1 ? 4 : 2)}
          </span>
        </Show>
      </div>
    </div>
  );
}

type SidebarTabId = 'tree' | 'lessons' | 'mcp' | 'files' | 'context' | 'settings' | 'pins' | 'health';

function SidebarTabs(props: {
  current: SidebarTabId;
  onSelect: (tab: SidebarTabId) => void;
}) {
  const tabs: Array<{ id: SidebarTabId; label: string; title: string }> = [
    { id: 'tree', label: 'Tree', title: 'Agent + fleet tree' },
    { id: 'lessons', label: 'Lessons', title: 'Lesson library' },
    { id: 'mcp', label: 'MCP', title: 'MCPL servers' },
    { id: 'files', label: 'Files', title: 'Workspace mounts + files' },
    { id: 'context', label: 'Context', title: 'Compiled context makeup' },
    { id: 'settings', label: 'Settings', title: 'Live context budget / tail, with preview' },
    { id: 'pins', label: 'Pins', title: 'Protected ranges — constrain what the fold plan may fold' },
    { id: 'health', label: 'Health', title: 'Runtime settings, failures, quarantine' },
  ];
  return (
    <div class="flex overflow-x-auto [scrollbar-width:none] border-b border-neutral-800 bg-neutral-900/40 text-[11px]">
      <For each={tabs}>{(t) => (
        <button
          type="button"
          class={`flex-1 px-1 xl:px-2 py-1.5 font-mono ${
            props.current === t.id
              ? 'text-neutral-100 bg-neutral-900 border-b border-cyan-700'
              : 'text-neutral-500 hover:text-neutral-300 hover:bg-neutral-900/60'
          }`}
          title={t.title}
          onClick={() => props.onSelect(t.id)}
        >
          {t.label}
        </button>
      )}</For>
    </div>
  );
}

function ScopeBar(props: {
  scopes: Array<{ id: string; label: string }>;
  scope: string;
  onChange: (scope: string) => void;
}) {
  return (
    <Show when={props.scopes.length > 1}>
      <div class="flex items-center gap-2 px-3 py-1.5 border-b border-neutral-800 bg-neutral-900/20 font-mono">
        <span class="text-neutral-600 uppercase tracking-wider text-[10px] shrink-0" title="Which process the panels below inspect — the host or a fleet child">
          inspecting
        </span>
        <select
          class="flex-1 min-w-0 bg-neutral-900 border border-neutral-700 rounded px-1.5 py-0.5
                 text-[11px] text-neutral-100 focus:outline-none focus:ring-1 focus:ring-cyan-700"
          value={props.scope}
          onChange={(e) => props.onChange(e.currentTarget.value)}
        >
          <For each={props.scopes}>{(s) => (
            <option value={s.id} selected={s.id === props.scope}>{s.label}</option>
          )}</For>
        </select>
      </div>
    </Show>
  );
}

function QuitConfirmModal(props: {
  childNames: string[];
  onAction: (action: 'kill-children' | 'detach' | 'cancel') => void;
}) {
  return (
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div class="bg-neutral-900 border border-neutral-700 rounded-lg shadow-2xl max-w-md w-full mx-4 p-5">
        <div class="text-amber-300 text-sm font-semibold mb-2">
          Quit requested
        </div>
        <p class="text-neutral-300 text-sm mb-3">
          {props.childNames.length === 1
            ? `1 fleet child is still running:`
            : `${props.childNames.length} fleet children are still running:`}
        </p>
        <ul class="text-xs font-mono text-neutral-400 mb-4 space-y-0.5">
          <For each={props.childNames}>{(n) => <li>· {n}</li>}</For>
        </ul>
        <div class="grid grid-cols-1 gap-2">
          <button
            type="button"
            class="px-3 py-1.5 rounded bg-rose-900/40 hover:bg-rose-900/60 text-rose-100 text-sm text-left"
            onClick={() => props.onAction('kill-children')}
            title="Stop each child gracefully, then exit."
          >
            <span class="font-semibold">Stop children & exit</span>
            <span class="text-rose-200/70 text-xs ml-2">graceful kill, then host shuts down</span>
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded bg-amber-900/30 hover:bg-amber-900/50 text-amber-100 text-sm text-left"
            onClick={() => props.onAction('detach')}
            title="Leave the children running; the host process exits anyway."
          >
            <span class="font-semibold">Detach & exit</span>
            <span class="text-amber-200/70 text-xs ml-2">children orphan, host exits</span>
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-sm text-left"
            onClick={() => props.onAction('cancel')}
            title="Cancel the quit request."
          >
            <span class="font-semibold">Cancel</span>
            <span class="text-neutral-500 text-xs ml-2">stay running</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function ReconnectBanner(props: { status: string }) {
  const [droppedSince, setDroppedSince] = createSignal<number | null>(null);
  const [now, setNow] = createSignal(Date.now());

  const updateDropTime = (): void => {
    if (props.status === 'open' || props.status === 'connecting') {
      setDroppedSince(null);
    } else if (droppedSince() === null) {
      setDroppedSince(Date.now());
    }
  };
  const trackStatus = (): void => { void props.status; updateDropTime(); };

  onMount(() => {
    trackStatus();
    const interval = setInterval(() => {
      trackStatus();
      setNow(Date.now());
    }, 1000);
    onCleanup(() => clearInterval(interval));
  });

  const elapsed = (): string => {
    const dropped = droppedSince();
    if (dropped === null) return '';
    const sec = Math.floor((now() - dropped) / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ${sec % 60}s`;
    return `${Math.floor(min / 60)}h ${min % 60}m`;
  };

  return (
    <Show when={droppedSince() !== null}>
      <div class="bg-rose-950/60 border-b border-rose-900 px-4 py-1.5 text-xs text-rose-200 flex items-center gap-2">
        <span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
        <span>Disconnected — retrying ({elapsed()} elapsed). Check the host process.</span>
      </div>
    </Show>
  );
}

function RecipePane(props: { welcome: WelcomeMessage | null; scope: string }) {
  const displayed = (): { name: string; description?: string; agentModel?: string; scopeLabel: string } | null => {
    if (!props.welcome) return null;
    if (props.scope === 'local') {
      return {
        name: props.welcome.recipe.name,
        ...(props.welcome.recipe.description ? { description: props.welcome.recipe.description } : {}),
        ...(props.welcome.agents[0]?.model ? { agentModel: props.welcome.agents[0].model } : {}),
        scopeLabel: 'parent',
      };
    }
    const child = props.welcome.childTrees.find(c => c.name === props.scope);
    if (!child) return null;
    if (!child.recipe) {
      return { name: child.name, scopeLabel: 'child' };
    }
    return {
      name: child.recipe.name,
      ...(child.recipe.description ? { description: child.recipe.description } : {}),
      ...(child.recipe.agentModel ? { agentModel: child.recipe.agentModel } : {}),
      scopeLabel: `child · ${child.name}`,
    };
  };

  return (
    <div class="border-t border-neutral-800 px-3 py-2 text-[11px] space-y-0.5">
      <div class="text-neutral-500 uppercase tracking-wider text-[10px] font-semibold flex items-center gap-2">
        <span>recipe</span>
        <Show when={displayed()}>
          <span class="text-neutral-600 normal-case tracking-normal">· {displayed()!.scopeLabel}</span>
        </Show>
      </div>
      <Show when={displayed()} fallback={<div class="text-neutral-600 italic">…</div>}>
        <div class="text-neutral-300">{displayed()!.name}</div>
        <Show when={displayed()!.description}>
          <div class="text-neutral-500 truncate" title={displayed()!.description}>
            {displayed()!.description}
          </div>
        </Show>
        <Show when={displayed()!.agentModel}>
          <div class="text-neutral-600 font-mono">
            {displayed()!.agentModel}
          </div>
        </Show>
      </Show>
    </div>
  );
}

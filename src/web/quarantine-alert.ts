/**
 * context-manager's quarantine status counts records (`count`), and one span
 * can hold several.
 */
export interface QuarantineCounts {
  count?: number;
  spans?: readonly unknown[];
}

/** The status context-manager's quarantine alarm hands its handler. */
export interface QuarantineStatus {
  count: number;
  keys: string[];
  spans?: readonly unknown[];
  /** context-manager's reason, on the all-clear only. Neither says the spans were compressed or their debt paid, and
   *  `operator-waiver-requested` says only that a release was asked in the episode: its write may have failed, and
   *  something else may have emptied the quarantine. */
  clearReason?: 'quarantine-empty' | 'operator-waiver-requested';
}

export function quarantineSpans(q: QuarantineCounts): number | undefined {
  if (!Array.isArray(q.spans)) return undefined;
  const records = q.count ?? 0;
  const spans = q.spans.length;
  const fits = records > 0 ? spans >= 1 && spans <= records : spans === 0;
  return fits ? spans : undefined;
}

export function quarantineHeld(q: QuarantineCounts): string {
  const records = q.count ?? 0;
  const spans = quarantineSpans(q);
  return spans !== undefined
    ? `${spans} span(s) in compression quarantine (${records} record(s))`
    : `${records} quarantine record(s) in compression quarantine (one span can hold several)`;
}

export function quarantineAlarmMessage(q: QuarantineCounts): string {
  return `${quarantineHeld(q)} — held spans stay whole and take room in the context budget. ` +
    "The host's health report lists them for this agent under compressionQuarantine. " +
    'docs/DEPLOYMENTS.md, "Compression quarantine", says how to read it and what the host offers.';
}

/** context-manager's quarantine alarm calls with records held at every
 *  alarm interval, and once with none when an episode it alarmed for in this
 *  process ends (an episode alarmed before a restart gets no all-clear). The
 *  all-clear goes under a kind of its own, so agent-framework's webhook
 *  cooldown for the alarm's kind can't swallow it. Its `clearReason`, which
 *  context-manager 0.29.0 gives, passes on when it is one it names. */
export function quarantineAlarm(status: QuarantineStatus): { kind: string; message: string; data: Record<string, unknown> } {
  if (status.count === 0) {
    // A release was asked in this episode (connectome quarantine). Whether it wrote, or what emptied the quarantine,
    // context-manager doesn't say, so neither does the alert.
    const waived = status.clearReason === 'operator-waiver-requested';
    const known = waived || status.clearReason === 'quarantine-empty';
    return {
      kind: 'compression-quarantine-clear',
      message: waived
        ? 'compression quarantine EMPTY; an operator\'s waiver was requested during this episode, which says neither ' +
          'that it emptied the quarantine nor that anything was compressed; alarm stands down.'
        : 'compression quarantine EMPTY; alarm stands down.',
      data: { count: 0, ...(known ? { clearReason: status.clearReason } : {}) },
    };
  }
  return {
    kind: 'compression-quarantine',
    message: quarantineAlarmMessage(status),
    data: { count: status.count, keys: status.keys },
  };
}

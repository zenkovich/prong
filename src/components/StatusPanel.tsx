import React, { useEffect, useMemo, useState } from 'react';
import { Animated, Easing, ScrollView, StyleSheet, View } from 'react-native';
import type { QueueItem } from '../git/types';
import { cancelOperation, dismissToast, MOCK_QUEUE, Operation, showErrors, useRepo, useStore } from '../state/store';
import { abortOp, cancelQueued, continueOp, removeStaleLock, stopOp, stopQueued, undoLast } from '../state/live';
import { FONT, useTheme } from '../theme';
import { Icon } from '../ui/Icon';
import { Button, PressScale, Spinner, Txt, useKeyboard } from '../ui/primitives';
import { keyLabel } from '../ui/platform';

const NO_ITEMS: QueueItem[] = [];
/** a lock unchanged for this long was probably left by a git that crashed (the engine refuses to delete it sooner) */
const STALE_LOCK_MS = 60_000;
/** an action that runs alone shows up once it takes this long (a checkout of a large repository) */
const SLOW_MS = 700;
const ago = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
const lockName = (p?: string) => p?.split('/').pop() ?? 'a lock';
/** a merge, rebase, cherry-pick or revert that stopped: short, so its Continue and Abort fit a narrow panel */
const OP_WORDS: Record<string, string> = { merge: 'merging', rebase: 'rebasing', 'cherry-pick': 'cherry-picking', revert: 'reverting' };

/** one entry of the queue list: an action of a repository's queue, or a long operation outside any (a clone) */
interface Task {
  key: string;
  label: string;
  state: QueueItem['state'];
  since: number;
  lock?: string;
  lockSince?: number;
  /** its id in the engine's queue (negative: the offline demo's) */
  queueId?: number;
  /** a long operation (fetch, pull, clone…): its progress is the panel's, its Stop needs no confirmation */
  opId?: string;
}
interface TaskGroup {
  key: string;
  title: string;
  /** the repository's folder (a stale lock is deleted there) */
  repoPath?: string;
  tasks: Task[];
}
const taskOf = (i: QueueItem): Task => ({ key: `q${i.id}`, label: i.label, state: i.state, since: i.since, lock: i.lock, lockSince: i.lockSince, queueId: i.id, opId: i.opId });
/** a task worth showing: a long operation, one that waits, or an action that takes a while (quick ones would flicker) */
const noticeable = (x: Task, now: number) => !!x.opId || x.state !== 'running' || now - x.since > SLOW_MS;

/**
 * The status panel on the right of the toolbar — the one place for status and progress (there is no status bar at
 * the bottom). Idle: the current branch, ahead / behind its upstream, a merge or rebase in progress with Continue and
 * Abort. While something runs: what it is, its progress and a stop button (a click shows git's output); an action
 * waiting for its turn or for another git process's lock (a click lists the queue: cancel, delete a stale lock).
 * After an action, its result for a few seconds (an error opens the error dialog). On the right: the queue's counter
 * (a click lists every task: this repository's, the other repositories', the long operations outside any queue — nothing
 * is refused while something runs, it waits its turn), the session's error count, a stopped engine, Undo of the last
 * action (⌘Z). On the start screen it has no branch and no Undo.
 */
export function StatusPanel({ welcome }: { welcome?: boolean }) {
  const t = useTheme();
  const repo = useRepo();
  const op = useStore((s) => s.operation);
  const engine = useStore((s) => s.engine);
  const errorCount = useStore((s) => s.errors.length);
  const repoPath = useStore((s) => (welcome ? undefined : s.repos.find((r) => r.id === s.activeTab && r.live)?.path));
  // the offline demo's repositories share one queue (no engine runs their work)
  const queueKey = welcome ? undefined : (repoPath ?? (repo.live ? undefined : MOCK_QUEUE));
  const queues = useStore((s) => s.queues);
  const longOps = useStore((s) => s.longOps);
  const repos = useStore((s) => s.repos);
  const queue = (queueKey ? queues[queueKey] : undefined) ?? NO_ITEMS;
  // everything waiting or running, this repository's first: the other repositories', then the long operations outside any
  // queue (a clone, a Git LFS download, an ssh test)
  const groups = useMemo(() => {
    const out: TaskGroup[] = [];
    const keys = Object.keys(queues).filter((k) => queues[k]?.length);
    keys.sort((a, b) => (a === queueKey ? -1 : b === queueKey ? 1 : 0));
    for (const k of keys) {
      const name = k === MOCK_QUEUE ? 'demo' : (repos.find((r) => r.path === k)?.name ?? k.split('/').filter(Boolean).pop() ?? k);
      out.push({ key: k, title: k === queueKey ? 'This repository · one at a time' : `${name} · one at a time`, repoPath: k === MOCK_QUEUE ? undefined : k, tasks: queues[k].map(taskOf) });
    }
    const inQueue = new Set(keys.flatMap((k) => queues[k].map((i) => i.opId)));
    const loose = longOps.filter((o) => !inQueue.has(o.opId));
    if (loose.length) out.push({ key: 'ops', title: 'Other operations', tasks: loose.map((o) => ({ key: `o${o.opId}`, label: o.label, state: 'running', since: o.since, opId: o.opId })) });
    return out;
  }, [queues, longOps, repos, queueKey]);
  const tasks = useMemo(() => groups.flatMap((g) => g.tasks), [groups]);
  const undo = useStore((s) => (!welcome && s.activeTab ? s.undo[s.activeTab] : undefined));
  // the newest notification while it lasts (they leave the store by themselves after a few seconds)
  const last = useStore((s) => s.toasts[s.toasts.length - 1]);
  const [pop, setPop] = useState<'log' | 'queue' | null>(null);
  // a clock for "taking a while" and lock ages, ticking only while something waits or runs
  const [now, setNow] = useState(() => Date.now());
  const busy = tasks.length > 0;
  useEffect(() => {
    if (!busy) return;
    const h = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(h);
  }, [busy]);
  const progress = useState(() => new Animated.Value(0))[0];
  useEffect(() => {
    Animated.timing(progress, { toValue: op?.progress ?? 0, duration: 80, easing: Easing.linear, useNativeDriver: false }).start();
  }, [op?.progress, progress]);

  const cur = repo.refs.find((r) => r.kind === 'branch' && r.current);
  const inOp = !welcome && repo.opKind && repo.opKind !== 'none' ? repo.opKind : null;
  // a long operation already has its progress here: its queue entry is not shown twice
  const queued = queue.filter((i) => !(op?.opId && i.opId === op.opId));
  const waiting = queued.find((i) => i.state === 'waiting-lock');
  const running = queued.find((i) => i.state === 'running');
  const showQueue = queued.length > 0 && (!!waiting || queued.length > 1 || now - queued[0].since > SLOW_MS);
  // the shown operation's own entry in a queue (whichever repository it runs in)
  const opTask = op?.opId ? tasks.find((x) => x.opId === op.opId) : undefined;
  // a long operation that waits for another git's lock says so (it used to sit at "0%" with no reason given)
  const opWaiting = opTask?.state === 'waiting-lock' ? opTask : undefined;
  // the queue's counter: shown once something in it is worth a look
  const showCount = tasks.some((x) => noticeable(x, now));
  const top = undo?.at(-1);
  // Escape closes the output or the queue list (they have no backdrop to click), and only it
  useKeyboard((e) => {
    if (e.key === 'Escape' && pop && !e.consumed) {
      e.consume();
      setPop(null);
    }
  });
  // a list whose subject is gone closes
  if (pop === 'log' && !op) setPop(null);
  if (pop === 'queue' && !tasks.length) setPop(null);

  let body: React.ReactNode;
  if (op && opWaiting) {
    body = (
      <PressScale onPress={() => setPop(pop === 'queue' ? null : 'queue')} scaleTo={1} outerStyle={styles.grow} style={styles.row} label="Action queue" testID="queue-status">
        <Icon name="lock" size={11} color={t.warn} />
        <Txt size={FONT.sm} color={t.warn} numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1 }}>
          {`Waiting for ${lockName(opWaiting.lock)} · ${op.label}`}
        </Txt>
      </PressScale>
    );
  } else if (op) {
    body = (
      <PressScale onPress={() => setPop(pop === 'log' ? null : 'log')} scaleTo={1} outerStyle={styles.grow} style={styles.row} label="Show the output" testID="activity-op">
        <Spinner size={11} />
        <Txt size={FONT.sm} numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1 }}>
          {op.label}
        </Txt>
        <Txt size={FONT.xs} faint mono style={{ marginLeft: 8 }}>
          {opTask?.state === 'queued' ? 'waits its turn' : `${Math.round(op.progress * 100)}%`}
        </Txt>
      </PressScale>
    );
  } else if (showQueue) {
    const head = waiting ?? queued[0];
    body = (
      <PressScale onPress={() => setPop(pop === 'queue' ? null : 'queue')} scaleTo={1} outerStyle={styles.grow} style={styles.row} label="Action queue" testID="queue-status">
        {waiting ? <Icon name="lock" size={11} color={t.warn} /> : <Spinner size={11} />}
        <Txt size={FONT.sm} color={waiting ? t.warn : t.text} numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1 }}>
          {waiting ? `Waiting for ${lockName(waiting.lock)} · ${head.label}` : `${head.label}…`}
          {queued.length > 1 ? ` · ${queued.length - 1} more` : ''}
        </Txt>
      </PressScale>
    );
  } else if (last) {
    const color = last.kind === 'error' ? t.del : last.kind === 'success' ? t.add : t.info;
    body = (
      <PressScale
        onPress={() => (last.errorId ? showErrors(last.errorId) : dismissToast(last.id))}
        scaleTo={1}
        outerStyle={styles.grow}
        style={styles.row}
        label={last.errorId ? 'Show the error' : 'Dismiss'}
        testID="status-notice"
      >
        <Icon name={last.kind === 'error' ? 'warning' : last.kind === 'success' ? 'check' : 'info'} size={11} color={color} />
        <Txt size={FONT.sm} color={color} numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1 }} testID="activity-result">
          {last.text}
          {last.detail ? <Txt size={FONT.xs} color={color}>{` · ${last.detail}`}</Txt> : null}
        </Txt>
        {last.errorId ? (
          <Txt size={FONT.xs} color={color} style={{ marginLeft: 6, textDecorationLine: 'underline' }}>
            details
          </Txt>
        ) : null}
      </PressScale>
    );
  } else if (!welcome && repo.loading) {
    body = (
      <View style={[styles.row, styles.grow]}>
        <Spinner size={11} />
        <Txt size={FONT.sm} muted style={{ marginLeft: 7 }}>
          loading
        </Txt>
      </View>
    );
  } else if (welcome) {
    body = (
      <View style={[styles.row, styles.grow]} testID="activity-idle">
        <View style={{ width: 6, height: 6, backgroundColor: engine.online ? t.add : t.del }} />
        <Txt size={FONT.sm} faint numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1 }}>
          {engine.online ? `engine · ${engine.git.replace('git version ', 'git ')}` : 'engine offline'}
        </Txt>
      </View>
    );
  } else {
    // a merge or rebase that stopped needs its buttons more than the upstream: that line gives way to them, the
    // branch name shrinks, and nothing is drawn over the error counter (at 1000 px "MERGE IN PR…" was cut off and
    // Abort sat on the counter)
    body = (
      <View style={[styles.row, styles.grow, { overflow: 'hidden' }]} testID="activity-branch">
        {cur ? <View style={{ width: 7, height: 7, backgroundColor: t.accent, flexShrink: 0 }} /> : <View style={{ flexShrink: 0 }}><Icon name="commit" size={11} color={t.warn} /></View>}
        <Txt size={FONT.sm} weight="600" numberOfLines={1} style={{ marginLeft: 7, flexShrink: 1, minWidth: 0 }}>
          {cur ? cur.name : repo.head ? `detached at ${repo.head.slice(0, 7)}` : repo.unborn ? repo.unborn : repo.live ? '…' : 'no branch'}
        </Txt>
        {inOp ? null : !cur && !repo.head && repo.unborn ? (
          <Txt size={FONT.xs} faint numberOfLines={1} style={{ marginLeft: 8, flexShrink: 3, minWidth: 0 }}>
            no commits yet
          </Txt>
        ) : cur?.upstream ? (
          <Txt size={FONT.xs} faint numberOfLines={1} style={{ marginLeft: 8, flexShrink: 3, minWidth: 0 }}>
            {[cur.ahead ? `↑${cur.ahead}` : '', cur.behind ? `↓${cur.behind}` : '', cur.gone ? `${cur.upstream} gone` : !cur.ahead && !cur.behind ? `= ${cur.upstream}` : cur.upstream].filter(Boolean).join(' ')}
          </Txt>
        ) : cur ? (
          <Txt size={FONT.xs} faint numberOfLines={1} style={{ marginLeft: 8, flexShrink: 3, minWidth: 0 }}>
            not published
          </Txt>
        ) : null}
        {inOp && (
          <>
            <Txt label size={9.5} color={t.warn} style={{ marginLeft: 8, flexShrink: 0 }} numberOfLines={1} testID="op-state">
              {OP_WORDS[inOp] ?? `${inOp} in progress`}
            </Txt>
            {/* a merge goes on with a commit in Changes; a rebase, cherry-pick or revert with Continue */}
            {inOp !== 'merge' && <Button small label="Continue" primary style={{ marginLeft: 6, height: 18, flexShrink: 0 }} onPress={continueOp} testID="op-continue" />}
            <Button small label="Abort" style={{ marginLeft: 4, height: 18, flexShrink: 0 }} onPress={() => abortOp()} testID="op-abort" />
          </>
        )}
      </View>
    );
  }

  return (
    <View style={{ flexDirection: 'row', alignItems: 'stretch', width: '100%', minWidth: 0 }} testID="activity-box">
      <View style={[styles.box, { borderColor: t.border, backgroundColor: t.bg }]} testID="status-bar">
        {body}
        {showCount && (
          <PressScale
            onPress={() => setPop(pop === 'queue' ? null : 'queue')}
            scaleTo={0.94}
            style={[styles.count, { borderColor: pop === 'queue' ? t.accent : t.border }]}
            hoverStyle={{ backgroundColor: t.hover }}
            label={`Queue: ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`}
            testID="queue-badge"
          >
            <Icon name="layers" size={10} color={pop === 'queue' ? t.accent : t.textMuted} />
            <Txt size={FONT.xs} mono color={pop === 'queue' ? t.accent : t.textMuted} style={{ marginLeft: 3 }} testID="queue-count">
              {tasks.length}
            </Txt>
          </PressScale>
        )}
        {op && (
          <PressScale onPress={cancelOperation} scaleTo={0.9} style={{ marginLeft: 6, padding: 2 }} hoverStyle={{ backgroundColor: t.hover }} label={`Stop ${op.label}`} testID="activity-stop">
            <Icon name="x" size={11} />
          </PressScale>
        )}
        {/* an action of the queue that takes a while (a checkout, a merge, a large discard): it can be stopped too */}
        {!op && showQueue && running && (
          <PressScale onPress={() => stopQueued(running.id, running.label)} scaleTo={0.9} style={{ marginLeft: 6, padding: 2 }} hoverStyle={{ backgroundColor: t.hover }} label={`Stop ${running.label}`} testID="queue-stop">
            <Icon name="x" size={11} />
          </PressScale>
        )}
        {errorCount > 0 && (
          <PressScale onPress={() => showErrors()} scaleTo={0.94} style={{ flexDirection: 'row', alignItems: 'center', marginLeft: 8, paddingHorizontal: 3 }} hoverStyle={{ backgroundColor: t.hover }} label={`Errors of this session: ${errorCount}`} testID="error-log-button">
            <Icon name="warning" size={11} color={t.del} />
            <Txt size={FONT.xs} color={t.del} style={{ marginLeft: 3 }}>
              {errorCount}
            </Txt>
          </PressScale>
        )}
        {!engine.online && !welcome && (
          <View style={{ flexDirection: 'row', alignItems: 'center', marginLeft: 8 }} testID="engine-offline">
            <View style={{ width: 6, height: 6, backgroundColor: t.del }} />
            <Txt size={FONT.xs} color={t.del} style={{ marginLeft: 4 }}>
              {repo.live ? 'engine offline' : 'mock'}
            </Txt>
          </View>
        )}
        {op && <Animated.View style={{ position: 'absolute', left: 0, bottom: 0, height: 2, backgroundColor: t.accent, width: progress.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />}
      </View>
      {!welcome && (
        <PressScale
          onPress={() => undoLast()}
          disabled={!top}
          scaleTo={0.94}
          style={[styles.undo, { borderColor: t.border, backgroundColor: t.bg }]}
          hoverStyle={{ backgroundColor: t.hover }}
          label={top ? keyLabel(`Undo ${top.label} (⌘Z)`) : 'Nothing to undo'}
          testID="undo-button"
        >
          <Icon name="undo" size={12} color={top ? t.text : t.textFaint} />
        </PressScale>
      )}
      {pop === 'log' && op && (
        <View style={[styles.pop, { backgroundColor: t.panel, borderColor: t.border, shadowColor: t.shadow }]} testID="op-log">
          <Txt label faint size={10} style={{ marginBottom: 6 }}>
            {op.label}
          </Txt>
          <ScrollView style={{ maxHeight: 220 }}>
            {op.log.length ? (
              op.log.map((l, i) => (
                <Txt key={i} size={FONT.xs} mono muted selectable>
                  {l}
                </Txt>
              ))
            ) : (
              <Txt size={FONT.xs} mono faint>
                …
              </Txt>
            )}
          </ScrollView>
        </View>
      )}
      {pop === 'queue' && <QueueList groups={groups} op={op} now={now} />}
    </View>
  );
}

/**
 * The queue under the panel: every repository's actions (one at a time each, this repository's first) and the long
 * operations outside any queue. A waiting one can be cancelled, the running one stopped, a stale lock deleted.
 */
function QueueList({ groups, op, now }: { groups: TaskGroup[]; op: Operation | null; now: number }) {
  const t = useTheme();
  return (
    <View style={[styles.pop, { backgroundColor: t.panel, borderColor: t.border, shadowColor: t.shadow }]} testID="queue-panel">
      <ScrollView style={{ maxHeight: 320 }}>
        {groups.map((g, gi) => (
          <View key={g.key} style={{ marginTop: gi ? 10 : 0 }} testID={`queue-group-${gi}`}>
            <Txt label faint size={10} style={{ marginBottom: 6 }} numberOfLines={1}>
              {g.title}
            </Txt>
            {g.tasks.map((i, n) => (
              <TaskRow key={i.key} task={i} n={n} repoPath={g.repoPath} op={op} now={now} />
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function TaskRow({ task: i, n, repoPath, op, now }: { task: Task; n: number; repoPath?: string; op: Operation | null; now: number }) {
  const t = useTheme();
  const stale = i.state === 'waiting-lock' && i.lockSince != null && now - i.lockSince > STALE_LOCK_MS;
  const shown = !!i.opId && i.opId === op?.opId;
  // the demo's stops at once; a long operation too, as the panel's own Stop does; another action is asked first
  const stop = () => {
    if (i.queueId != null && i.queueId < 0) return cancelQueued(i.queueId);
    if (i.opId) return void stopOp(i.opId);
    if (i.queueId != null) stopQueued(i.queueId, i.label);
  };
  const testKey = i.queueId ?? i.opId;
  return (
    <View style={{ paddingVertical: 4, borderTopWidth: n ? 1 : 0, borderColor: t.border }} testID={`queue-item-${i.state}`}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View style={{ width: 16 }}>{i.state === 'running' ? <Spinner size={11} /> : i.state === 'waiting-lock' ? <Icon name="lock" size={11} color={t.warn} /> : <Txt size={FONT.xs} faint>{n + 1}</Txt>}</View>
        <Txt size={FONT.sm} numberOfLines={1} style={{ flex: 1 }}>
          {i.label}
        </Txt>
        <Txt size={FONT.xs} faint style={{ marginLeft: 8 }}>
          {i.state === 'running' ? (shown && op!.progress > 0 ? `running · ${Math.round(op!.progress * 100)}%` : `running · ${ago(now - i.since)}`) : i.state === 'queued' ? (n <= 1 ? 'next in line' : `waiting · ${ago(now - i.since)}`) : `waiting · ${ago(now - i.since)}`}
        </Txt>
        {i.state !== 'running' && i.queueId != null ? (
          <PressScale onPress={() => cancelQueued(i.queueId!)} scaleTo={0.9} style={{ marginLeft: 6, padding: 2 }} hoverStyle={{ backgroundColor: t.hover }} label={`Cancel ${i.label}`} testID={`queue-cancel-${testKey}`}>
            <Icon name="x" size={11} />
          </PressScale>
        ) : (
          <PressScale onPress={stop} scaleTo={0.9} style={{ marginLeft: 6, padding: 2 }} hoverStyle={{ backgroundColor: t.hover }} label={`Stop ${i.label}`} testID={`queue-stop-${testKey}`}>
            <Icon name="stop" size={11} />
          </PressScale>
        )}
      </View>
      {i.state === 'waiting-lock' && (
        <View style={{ marginLeft: 16, marginTop: 3 }}>
          <Txt size={FONT.xs} color={t.warn}>
            {lockName(i.lock)} is held by another git process{i.lockSince ? `, unchanged for ${ago(now - i.lockSince)}` : ''}. Runs as soon as it is released.
          </Txt>
          {stale && repoPath && (
            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 4 }}>
              <Button small danger label={`Delete ${lockName(i.lock)}…`} onPress={() => removeStaleLock(repoPath, i.lock!)} testID="queue-remove-lock" />
              <Txt size={FONT.xs} faint style={{ marginLeft: 8, flexShrink: 1 }}>
                only if no git is running here: a crash leaves it behind
              </Txt>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  box: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', height: 24, paddingHorizontal: 10, borderWidth: 1, overflow: 'hidden' },
  undo: { height: 24, width: 28, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderLeftWidth: 0 },
  count: { flexDirection: 'row', alignItems: 'center', height: 16, marginLeft: 6, paddingHorizontal: 4, borderWidth: 1, flexShrink: 0 },
  pop: { position: 'absolute', top: 27, right: 0, width: 480, borderWidth: 1, padding: 10, zIndex: 80, shadowOpacity: 0.3, shadowRadius: 12, shadowOffset: { width: 0, height: 4 } },
});

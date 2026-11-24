import React, { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import type { AgentCheck } from '../git/GitClient';
import * as live from '../state/live';
import { closeDialog, setState, toast, updateAgentSettings, useStore } from '../state/store';
import { FONT, useTheme } from '../theme';
import { Icon } from '../ui/Icon';
import { Modal } from '../ui/overlays';
import { OS_NAME } from '../ui/platform';
import { Button, Input, Spinner, Txt } from '../ui/primitives';

/**
 * The local agent set up from inside Prong: Claude Code installed with its official installer, signed in, found.
 * Each step runs in a terminal window the engine opens (the installer shows its progress there, the sign-in opens
 * the browser); while this is on screen Claude Code is looked for again every few seconds, so the steps tick off
 * by themselves.
 */

const GUIDE = 'https://code.claude.com/docs/en/setup';
const INSTALL = OS_NAME === 'windows' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash';

/** Claude Code works and is not known to be signed out (an older one cannot say: it counts as signed in) */
export const agentIsReady = (c: AgentCheck | null | undefined) => !!c?.ok && c.signedIn !== false;

/** what the tab bar's "set up agent" button needs: the engine runs and has said Claude Code is not ready */
export function useAgentNeedsSetup() {
  const online = useStore((s) => s.engine.online);
  const check = useStore((s) => s.agentAvailable);
  const provider = useStore((s) => s.agent.settings.provider);
  return online && provider === 'anthropic-claude-code' && !!check && !agentIsReady(check);
}

async function recheck(): Promise<AgentCheck | null> {
  const r = await live.client.agentCheck().catch(() => null);
  if (!r) return null;
  setState({ agentAvailable: r });
  updateAgentSettings({ connected: r.ok, cliVersion: r.ok ? r.version.replace(/\s*\(Claude Code\)/, '') : '' });
  return r;
}

/** one step: its number (a tick once done), what it is, and its buttons on the right */
function Row({ n, done, title, detail, children }: { n: number; done: boolean; title: string; detail: string; children?: React.ReactNode }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 8, borderTopWidth: n > 1 ? 1 : 0, borderColor: t.border }} testID={`agent-setup-step-${n}`}>
      <View style={{ width: 22, height: 22, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: done ? t.add : t.borderStrong, backgroundColor: done ? t.add : 'transparent', marginRight: 10, marginTop: 1 }}>
        {done ? (
          <Icon name="check" size={12} color={t.accentText} />
        ) : (
          <Txt size={FONT.xs} weight="700" muted>
            {String(n)}
          </Txt>
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt size={FONT.sm} weight="600">
          {title}
        </Txt>
        <Txt size={FONT.xs} muted style={{ marginTop: 2, lineHeight: 15 }}>
          {detail}
        </Txt>
      </View>
      {children ? <View style={{ marginLeft: 10, flexDirection: 'row', alignItems: 'center' }}>{children}</View> : null}
    </View>
  );
}

export function AgentSetupDialog() {
  return (
    <Modal title="Set up the agent" width={560} testID="agent-setup-dialog">
      <AgentSetup />
    </Modal>
  );
}

/** `inline`: inside Agent → Settings, which has the path field and the check button of its own */
export function AgentSetup({ inline }: { inline?: boolean }) {
  const t = useTheme();
  const online = useStore((s) => s.engine.online);
  const check = useStore((s) => s.agentAvailable);
  const settings = useStore((s) => s.agent.settings);
  const [running, setRunning] = useState<'install' | 'signin' | null>(null);
  const [checking, setChecking] = useState(false);
  const installed = !!check?.ok;
  const signedIn = check?.signedIn;
  const ready = agentIsReady(check);

  const look = useCallback(async () => {
    setChecking(true);
    await recheck();
    setChecking(false);
  }, []);
  // looked for again while on screen and not ready: the installer and the sign-in finish in their own window
  useEffect(() => {
    if (!online || ready) return;
    void recheck();
    const id = setInterval(() => void recheck(), 3000);
    return () => clearInterval(id);
  }, [online, ready]);

  const step = async (which: 'install' | 'signin') => {
    setRunning(which);
    try {
      await live.client.agentSetup(which);
      toast(which === 'install' ? 'Installing Claude Code' : 'Signing in to Claude Code', 'info', which === 'install' ? 'The installer runs in the terminal window that opened.' : 'The browser opens to sign in; the terminal window says when it is done.');
    } catch (e: any) {
      toast(which === 'install' ? 'The installer did not start' : 'The sign-in did not start', 'error', String(e?.message ?? e));
    } finally {
      setTimeout(() => setRunning(null), 4000);
    }
  };
  // saved as typed (the next look, within seconds, uses it)
  const savePath = (cliPath: string) => {
    updateAgentSettings({ cliPath });
    void live.saveSettings({ agent: { provider: settings.provider, model: settings.model, cliPath, sourcesPath: settings.sourcesPath, askBeforeApply: settings.askBeforeApply, autoRollbackOnBuildError: settings.autoRollbackOnBuildError } });
  };

  if (!online)
    return (
      <Txt size={FONT.sm} muted style={{ lineHeight: 18 }}>
        The git engine is offline: the agent can be set up once it runs.
      </Txt>
    );

  return (
    <View testID="agent-setup">
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: 8, borderWidth: 1, borderColor: ready ? t.add : t.accent, backgroundColor: ready ? 'transparent' : t.accentSoft, marginBottom: 6 }}>
        <Icon name={ready ? 'check' : 'warning'} size={13} color={ready ? t.add : t.accent} />
        <Txt size={FONT.sm} style={{ marginLeft: 8, flex: 1 }} testID="agent-setup-status">
          {ready ? `Claude Code is ready${check?.version ? ` · ${check.version.replace(/\s*\(Claude Code\)/, '')}` : ''}` : !installed ? 'The agent is Claude Code on this computer, and it is not installed.' : 'Claude Code is installed, but not signed in.'}
        </Txt>
        {checking || (!ready && running) ? <Spinner size={12} /> : null}
      </View>

      <Row n={1} done={installed} title="Install Claude Code" detail={installed ? `${check?.path ?? ''}` : `Runs the official installer in a terminal window: ${INSTALL}`}>
        {!installed && <Button small primary label={running === 'install' ? 'Installing…' : 'Install'} icon="terminal" disabled={!!running} onPress={() => void step('install')} testID="agent-setup-install" />}
        {!installed && <Button small label="Copy" icon="copy" style={{ marginLeft: 6 }} onPress={() => live.copyText(INSTALL)} testID="agent-setup-copy" />}
      </Row>
      <Row
        n={2}
        done={signedIn === true || (installed && signedIn == null)}
        title="Sign in"
        detail={signedIn === true ? `Signed in${check?.authMethod ? ` (${check.authMethod})` : ''}.` : installed && signedIn == null ? 'This Claude Code does not say whether it is signed in; a run tells.' : 'Opens the browser to sign in with a Claude Pro, Max, Team, Enterprise or Console account (claude auth login).'}
      >
        {installed && signedIn === false && <Button small primary label={running === 'signin' ? 'Signing in…' : 'Sign in'} icon="user" disabled={!!running} onPress={() => void step('signin')} testID="agent-setup-signin" />}
      </Row>
      <Row n={3} done={ready} title="Ready" detail={ready ? 'Ask the agent in the tab bar (AGENT) or in its chat.' : 'Prong looks for Claude Code again every few seconds while this is open.'}>
        {!inline && <Button small label="Check now" icon="refresh" onPress={() => void look()} testID="agent-setup-check" />}
      </Row>

      {!inline && (
        <View style={{ marginTop: 8 }}>
          <Txt size={FONT.xs} muted weight="600" style={{ marginBottom: 4 }}>
            Installed somewhere else? The path to claude
          </Txt>
          <Input value={settings.cliPath} onChange={savePath} mono placeholder={check?.path ? `found: ${check.path}` : 'empty: claude on the PATH or in ~/.local/bin'} testID="agent-setup-path" />
        </View>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 10, flexWrap: 'wrap', gap: 6 } as any}>
        <Button small label="Installation guide" icon="external" onPress={() => void live.openUrl(GUIDE)} testID="agent-setup-guide" />
        {!inline && ready && <Button small primary label="Done" icon="check" onPress={closeDialog} testID="agent-setup-done" />}
      </View>
    </View>
  );
}

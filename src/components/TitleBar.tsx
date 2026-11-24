import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { customTitleBar, onWindowState, setChromeColor, windowAction } from '../desktop';
import { TABS_H, useTheme } from '../theme';
import { Icon } from '../ui/Icon';
import { PressScale } from '../ui/primitives';

/**
 * The tab bar as the window's title bar, in the Windows shell (windows/Launcher.cs), which has no caption of its
 * own: the app's icon on the left (a click opens the window menu), minimize, maximize and close on the right, the
 * bar itself where the window is dragged from. Elsewhere (macOS, a browser) none of this is drawn.
 */

/** Props that make a view the place the window is dragged by (CSS app-region, see App.tsx); none outside the shell. */
export const dragRegion = (): object => (customTitleBar() ? { dataSet: { appRegion: 'drag' } } : {});

/** The tab bar's colour goes to the shell: the frame and the resize strip above the bar take it. */
export function useChromeColor(color: string) {
  useEffect(() => {
    if (customTitleBar()) void setChromeColor(color);
  }, [color]);
}

const ICON = require('../../assets/prong-icon.png');

export function AppIcon() {
  const t = useTheme();
  if (!customTitleBar()) return null;
  return (
    <PressScale onPress={() => void windowAction('menu')} scaleTo={0.9} style={styles.appIcon} hoverStyle={{ backgroundColor: t.hover }} label="Prong: the window menu" testID="window-menu">
      <Image source={ICON} style={{ width: 16, height: 16 }} />
    </PressScale>
  );
}

function useMaximized() {
  const [max, setMax] = useState(false);
  useEffect(() => {
    let live = true;
    void windowAction('state').then((m) => live && setMax(!!m));
    const off = onWindowState(setMax);
    return () => {
      live = false;
      off();
    };
  }, []);
  return max;
}

/** Windows' own three buttons, in the bar's colours; close turns red under the pointer as Windows' does. */
export function WindowControls() {
  const t = useTheme();
  const max = useMaximized();
  if (!customTitleBar()) return null;
  const line = t.textMuted;
  return (
    <View style={styles.controls}>
      <PressScale onPress={() => void windowAction('minimize')} scaleTo={1} style={styles.control} hoverStyle={{ backgroundColor: t.hover }} label="Minimize" testID="window-minimize">
        <View style={{ width: 10, height: 1, backgroundColor: line }} />
      </PressScale>
      <PressScale onPress={() => void windowAction('maximize')} scaleTo={1} style={styles.control} hoverStyle={{ backgroundColor: t.hover }} label={max ? 'Restore' : 'Maximize'} testID="window-maximize">
        {max ? (
          // two windows, one behind the other: restore
          <View style={{ width: 10, height: 10 }}>
            <View style={{ position: 'absolute', right: 0, top: 0, width: 8, height: 8, borderWidth: 1, borderColor: line }} />
            <View style={{ position: 'absolute', left: 0, bottom: 0, width: 8, height: 8, borderWidth: 1, borderColor: line, backgroundColor: t.bg }} />
          </View>
        ) : (
          <View style={{ width: 10, height: 10, borderWidth: 1, borderColor: line }} />
        )}
      </PressScale>
      <PressScale onPress={() => void windowAction('close')} scaleTo={1} style={styles.control} hoverStyle={{ backgroundColor: '#c42b1c' }} label="Close" testID="window-close">
        {({ hovered }) => <Icon name="x" size={13} color={hovered ? '#ffffff' : line} />}
      </PressScale>
    </View>
  );
}

const styles = StyleSheet.create({
  appIcon: { width: 28, height: 26, alignItems: 'center', justifyContent: 'center', marginBottom: 2, marginRight: 4 },
  // flush with the window's top right corner, the full height of the bar
  controls: { flexDirection: 'row', alignSelf: 'stretch', marginRight: -6, marginLeft: 8 },
  // the bar's height less its bottom border
  control: { width: 46, height: TABS_H - 1, alignItems: 'center', justifyContent: 'center' },
});

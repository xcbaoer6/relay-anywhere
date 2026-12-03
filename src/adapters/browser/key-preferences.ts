import type { KeyPreferences } from '../../ports/key-preferences.js';

const key = 'ra.cmd-as-ctrl';

export const browserKeyPreferences: KeyPreferences = {
  readCmdAsCtrl() {
    return localStorage.getItem(key) === '1';
  },
  writeCmdAsCtrl(on: boolean) {
    localStorage.setItem(key, on ? '1' : '0');
  },
};

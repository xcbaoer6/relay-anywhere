/** Client-side key preferences, persisted per browser and never sent anywhere. */
export interface KeyPreferences {
  readCmdAsCtrl(): boolean;
  writeCmdAsCtrl(on: boolean): void;
}

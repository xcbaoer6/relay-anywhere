// Session lifecycle as a pure state machine. No timers, no I/O: transitions
// return effects for the composition root to perform (schedule retry, release
// input, surface a banner). Close-code semantics come from the protocol:
//   4001 taken | 4003 busy | 1008 grant ended | 1006 abnormal (network)

export type SessionStatus =
  | 'idle' | 'connecting' | 'live' | 'taken' | 'busy'
  | 'grantEnded' | 'failed' | 'closed';

export type SessionEvent =
  | { type: 'connect' }
  | { type: 'opened' }
  | { type: 'socketClosed'; code: number }
  | { type: 'retryFired' }
  | { type: 'userClose' }
  | { type: 'fatalError' };

export type SessionEffect =
  | 'openSocket' | 'scheduleRetry' | 'cancelRetry'
  | 'releaseInput' | 'notifyTaken' | 'notifyEnded';

export interface MachineState {
  status: SessionStatus;
  /** Reconnect attempts since the last successful open. */
  attempt: number;
  /** True while this client holds desktop input. */
  holding: boolean;
  lastCloseCode: number | null;
}

export const MAX_RECONNECT_ATTEMPTS = 5;

export const initialState: MachineState = {
  status: 'idle', attempt: 0, holding: false, lastCloseCode: null,
};

export function transition(
  state: MachineState,
  event: SessionEvent,
): { state: MachineState; effects: SessionEffect[] } {
  switch (event.type) {
    case 'connect':
      if (state.status === 'idle' || state.status === 'closed' || state.status === 'taken' || state.status === 'failed') {
        return { state: { ...state, status: 'connecting', attempt: 0 }, effects: ['openSocket'] };
      }
      return { state, effects: [] };
    case 'opened':
      if (state.status === 'connecting') {
        return { state: { ...state, status: 'live', attempt: 0 }, effects: [] };
      }
      return { state, effects: [] };
    case 'retryFired':
      if (state.status === 'connecting') return { state, effects: ['openSocket'] };
      return { state, effects: [] };
    case 'userClose':
      return {
        state: { ...state, status: 'closed', holding: false },
        effects: ['cancelRetry', 'releaseInput'],
      };
    case 'fatalError':
      return {
        state: { ...state, status: 'failed', holding: false },
        effects: ['cancelRetry', 'releaseInput'],
      };
    case 'socketClosed': {
      const base = { ...state, lastCloseCode: event.code, holding: false };
      if (event.code === 4001) {
        return { state: { ...base, status: 'taken' }, effects: ['releaseInput', 'notifyTaken'] };
      }
      if (event.code === 4003) {
        return { state: { ...base, status: 'busy' }, effects: ['releaseInput'] };
      }
      if (event.code === 1008) {
        return { state: { ...base, status: 'grantEnded' }, effects: ['releaseInput', 'notifyEnded'] };
      }
      if (event.code === 1000) {
        return { state: { ...base, status: 'closed' }, effects: ['releaseInput'] };
      }
      // Abnormal closure: retry while attempts remain.
      if (state.status === 'connecting' || state.status === 'live') {
        if (state.attempt < MAX_RECONNECT_ATTEMPTS) {
          return {
            state: { ...base, status: 'connecting', attempt: state.attempt + 1 },
            effects: ['releaseInput', 'scheduleRetry'],
          };
        }
        return { state: { ...base, status: 'failed' }, effects: ['releaseInput'] };
      }
      return { state: base, effects: ['releaseInput'] };
    }
  }
}

/** Whether a fresh user-initiated takeover is allowed from this status. */
export function canTakeOver(status: SessionStatus): boolean {
  return status === 'live' || status === 'taken' || status === 'busy';
}

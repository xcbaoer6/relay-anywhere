import type { TransportErrorKind } from '../../ports/errors.js';
import type { StreamMode } from '../../ports/host-transport.js';

export type SessionStatus =
  | 'idle'
  | 'connecting'
  | 'watching'
  | 'controlling'
  | 'grantEnded'
  | 'failed'
  | 'closed';
export type SessionNotice = 'taken' | 'claimFailed' | 'releasing' | null;

export type SessionEvent =
  | { type: 'connect' | 'ready' | 'take' | 'release' | 'retryFired' | 'userClose' }
  | { type: 'connectionLost'; reason: TransportErrorKind }
  | { type: 'fatalError'; reason: TransportErrorKind };

export type SessionEffect =
  | 'openSocket'
  | 'closeSocket'
  | 'scheduleRetry'
  | 'cancelRetry'
  | 'releaseInput'
  | 'resetInput';

export interface MachineState {
  status: SessionStatus;
  mode: StreamMode;
  attempt: number;
  notice: SessionNotice;
  failure: TransportErrorKind | null;
}

type Result = { state: MachineState; effects: SessionEffect[] };
const MAX_RECONNECT_ATTEMPTS = 5;

export const initialState: MachineState = {
  status: 'idle',
  mode: 'view',
  attempt: 0,
  notice: null,
  failure: null,
};

function reconnectWatching(notice: SessionNotice, effects: SessionEffect[]): Result {
  return {
    state: { ...initialState, status: 'connecting', notice },
    effects: [...effects, 'openSocket'],
  };
}

export function transition(state: MachineState, event: SessionEvent): Result {
  switch (event.type) {
    case 'connect':
      if (state.status === 'idle' || state.status === 'closed' || state.status === 'failed') {
        return reconnectWatching(null, ['cancelRetry']);
      }
      break;
    case 'ready':
      if (state.status === 'connecting') {
        return {
          state: {
            ...state,
            status: state.mode === 'claim' ? 'controlling' : 'watching',
            attempt: 0,
            notice: state.notice === 'releasing' ? null : state.notice,
          },
          effects: [],
        };
      }
      break;
    case 'take':
      if (state.status === 'watching') {
        return {
          state: { ...initialState, status: 'connecting', mode: 'claim' },
          effects: ['openSocket'],
        };
      }
      break;
    case 'release':
      if (state.mode === 'claim') {
        return reconnectWatching('releasing', ['releaseInput']);
      }
      break;
    case 'retryFired':
      if (state.status === 'connecting' && state.attempt > 0) {
        return { state, effects: ['openSocket'] };
      }
      break;
    case 'userClose':
      return {
        state: { ...initialState, status: 'closed' },
        effects: ['cancelRetry', 'releaseInput', 'closeSocket'],
      };
    case 'fatalError':
      return {
        state: { ...initialState, status: 'failed', failure: event.reason },
        effects: ['cancelRetry', 'releaseInput', 'closeSocket'],
      };
    case 'connectionLost':
      return afterConnectionLoss(state, event.reason);
  }
  return { state, effects: [] };
}

function afterConnectionLoss(state: MachineState, reason: TransportErrorKind): Result {
  if (
    state.status !== 'watching' &&
    state.status !== 'controlling' &&
    state.status !== 'connecting'
  ) {
    return { state, effects: [] };
  }
  const effects: SessionEffect[] = ['resetInput', 'closeSocket'];
  if (reason === 'grantEnded') {
    return { state: { ...initialState, status: 'grantEnded', failure: reason }, effects };
  }
  if (state.mode === 'claim' && reason === 'taken') return reconnectWatching('taken', effects);
  if (state.mode === 'claim' && (reason === 'busy' || state.status === 'connecting')) {
    return reconnectWatching('claimFailed', effects);
  }
  if (
    reason === 'unauthorized' ||
    reason === 'protocol' ||
    state.attempt >= MAX_RECONNECT_ATTEMPTS
  ) {
    return { state: { ...initialState, status: 'failed', failure: reason }, effects };
  }
  return {
    state: {
      ...initialState,
      status: 'connecting',
      notice: state.notice,
      attempt: state.attempt + 1,
    },
    effects: [...effects, 'scheduleRetry'],
  };
}

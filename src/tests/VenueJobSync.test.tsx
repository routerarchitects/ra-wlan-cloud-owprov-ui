import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, act, screen } from '@testing-library/react';
import { ChakraProvider } from '@chakra-ui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockAuthState = vi.hoisted(() => ({
  token: 'token-u1',
  user: { id: 'user-1', email: 'u1@example.com' } as { id: string; email: string } | undefined,
  isUserLoaded: true,
}));

vi.mock('utils/axiosInstances', () => ({
  secUrl: 'http://localhost/sec/v1',
  axiosSec: { defaults: { baseURL: 'http://localhost/sec/v1', headers: { common: {} } } },
  axiosProv: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: 'http://localhost/prov/v1', headers: { common: {} } },
  },
  axiosProvV2: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: 'http://localhost/prov/v2', headers: { common: {} } },
  },
}));

vi.mock('contexts/AuthProvider', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

import { axiosProv } from 'utils/axiosInstances';
import { ProvisioningSocketProvider } from 'contexts/ProvisioningSocketProvider';
import { useProvisioningStore } from 'contexts/ProvisioningSocketProvider/useStore';
import {
  useRebootVenueDevices,
  useUpdateVenueDevices,
  useUpgradeVenueDevices,
} from 'hooks/Network/Venues';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.OPEN;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private listeners: Record<string, Array<(ev: MessageEvent<string>) => void>> = {};

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(event: string, cb: (ev: MessageEvent<string>) => void) {
    this.listeners[event] = this.listeners[event] || [];
    this.listeners[event].push(cb);
  }

  removeEventListener(event: string, cb: (ev: MessageEvent<string>) => void) {
    this.listeners[event] = (this.listeners[event] || []).filter((fn) => fn !== cb);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  emitClose() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  emitMessage(payload: unknown) {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const cb of this.listeners.message ?? []) {
      cb(event);
    }
  }

  getMessageListeners() {
    return [...(this.listeners.message ?? [])];
  }
}

const OriginalWebSocket = globalThis.WebSocket;

const resetStore = () => {
  useProvisioningStore.setState({
    availableLogTypes: [],
    hiddenLogIds: [],
    lastMessage: undefined,
    allMessages: [],
    eventListeners: [],
    webSocket: undefined,
    isWebSocketOpen: false,
    isWebSocketAuthenticated: false,
    socketUserId: '',
    socketSessionId: 0,
    currentToken: '',
    currentTokenUserId: '',
    activeJobsUserId: '',
    activeJobs: [],
    jobStates: {},
    terminalShown: {},
    lastSearchResults: [],
    errors: [],
  });
};

const wrapProvider = (queryClient: QueryClient, ui?: React.ReactNode) => (
  <ChakraProvider>
    <QueryClientProvider client={queryClient}>
      <ProvisioningSocketProvider>
        <div>{ui}</div>
      </ProvisioningSocketProvider>
    </QueryClientProvider>
  </ChakraProvider>
);

const renderWithProviders = (ui?: React.ReactNode) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: 0 }, mutations: { retry: 0 } },
  });
  return { ...render(wrapProvider(queryClient, ui)), queryClient };
};

const switchAuth = (
  rerender: (ui: React.ReactElement) => void,
  queryClient: QueryClient,
  next: Partial<typeof mockAuthState>,
  ui?: React.ReactNode,
) => {
  Object.assign(mockAuthState, next);
  rerender(wrapProvider(queryClient, ui));
};

const seedStoredJobs = (
  userId: string,
  jobs: Array<{ jobId: string; type: string; venueId: string }>,
) => {
  localStorage.setItem(`owprov.activeVenueJobs.${userId}`, JSON.stringify(jobs));
};

const authenticateSocket = (ws: MockWebSocket, helper = 'venue_rebooter', id = 3000) => {
  act(() => {
    ws.emitOpen();
    ws.emitMessage({ notificationTypes: [{ id, helper }], success: 'Welcome!' });
  });
};

const emitStatus = (ws: MockWebSocket, jobs: Array<Record<string, unknown>>) => {
  act(() => {
    ws.emitMessage({ type: 'venue_job_status', jobs });
  });
};

describe('Venue job WebSocket synchronization and recovery tests', () => {
  const mockedPut = axiosProv.put as unknown as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    MockWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
    mockAuthState.token = 'token-u1';
    mockAuthState.user = { id: 'user-1', email: 'u1@example.com' };
    mockAuthState.isUserLoaded = true;
    resetStore();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = OriginalWebSocket;
  });

  it('tracks update, reboot, and upgrade jobs in user-scoped localStorage', async () => {
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ChakraProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </ChakraProvider>
    );

    mockedPut
      .mockResolvedValueOnce({ data: { jobId: 'job-cfg', serialNumbers: ['sn1'] } })
      .mockResolvedValueOnce({ data: { jobId: 'job-reb', serialNumbers: ['sn1'] } })
      .mockResolvedValueOnce({ data: { jobId: 'job-upg', serialNumbers: ['sn1'] } });

    const { result: upd } = renderHook(() => useUpdateVenueDevices({ id: 'venue-1' }), { wrapper });
    const { result: reb } = renderHook(() => useRebootVenueDevices({ id: 'venue-1' }), { wrapper });
    const { result: upg } = renderHook(() => useUpgradeVenueDevices(), { wrapper });

    await act(async () => {
      await upd.current.mutateAsync();
      await reb.current.mutateAsync();
      await upg.current.mutateAsync({ id: 'venue-2', revision: 'rev-1' });
    });

    const stored = JSON.parse(localStorage.getItem('owprov.activeVenueJobs.user-1') ?? '[]');
    expect(stored).toEqual([
      { jobId: 'job-cfg', type: 'venue_config_update', venueId: 'venue-1' },
      { jobId: 'job-reb', type: 'venue_reboot', venueId: 'venue-1' },
      { jobId: 'job-upg', type: 'venue_upgrade', venueId: 'venue-2' },
    ]);
  });

  it('waits for WS auth, batches tracked IDs on one 30s timer, checks readyState, and stops when terminal', () => {
    localStorage.setItem(
      'owprov.activeVenueJobs.user-1',
      JSON.stringify([{ jobId: 'j-1', type: 'venue_reboot', venueId: 'v-1' }]),
    );

    renderWithProviders();
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];

    act(() => ws.emitOpen());
    expect(ws.sent).toEqual(['token:token-u1']);

    act(() => vi.advanceTimersByTime(60000));
    expect(ws.sent).toEqual(['token:token-u1']);

    // Authenticated welcome triggers immediate single batched sync
    act(() => {
      ws.emitMessage({ notificationTypes: [{ id: 3000, helper: 'venue_rebooter' }], success: 'Welcome!' });
    });
    expect(ws.sent).toHaveLength(2);
    expect(JSON.parse(ws.sent[1])).toEqual({
      type: 'venue_job_status_sync',
      jobIds: ['j-1'],
    });
    expect(ws.sent[1]).not.toContain('userId');
    expect(ws.sent[1]).not.toContain('email');

    // Track second job and confirm one shared 30s timer batches both
    act(() => {
      useProvisioningStore.getState().trackVenueJob('user-1', {
        jobId: 'j-2',
        type: 'venue_config_update',
        venueId: 'v-2',
      });
      vi.advanceTimersByTime(30000);
    });
    expect(ws.sent).toHaveLength(3);
    expect(JSON.parse(ws.sent[2])).toEqual({
      type: 'venue_job_status_sync',
      jobIds: ['j-1', 'j-2'],
    });

    // Guard against non-OPEN socket readyState
    ws.readyState = MockWebSocket.CLOSED;
    act(() => useProvisioningStore.getState().syncTrackedJobs());
    expect(ws.sent).toHaveLength(3);
    ws.readyState = MockWebSocket.OPEN;

    // Terminal response clears activeJobs and stops 30s timer
    act(() => {
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [
          { jobId: 'j-1', operation: 'venue_reboot', venueId: 'v-1', status: 'completed', succeededCount: 2, failedCount: 0, pendingCount: 0 },
          { jobId: 'j-2', operation: 'venue_config_update', venueId: 'v-2', status: 'completed', succeededCount: 1, failedCount: 0, pendingCount: 0 },
        ],
      });
      vi.advanceTimersByTime(60000);
    });
    expect(ws.sent).toHaveLength(3);
    expect(localStorage.getItem('owprov.activeVenueJobs.user-1')).toBeNull();
  });

  it('keeps omitted jobs, ignores invalid status, displays partial completion cleanly, and enforces strict monotonicity & dedup', () => {
    localStorage.setItem(
      'owprov.activeVenueJobs.user-1',
      JSON.stringify([
        { jobId: 'j-partial', type: 'venue_reboot', venueId: 'v-1' },
        { jobId: 'j-omitted', type: 'venue_upgrade', venueId: 'v-1' },
        { jobId: 'j-fast', type: 'venue_reboot', venueId: 'v-1' },
        { jobId: 'j-fail-first', type: 'venue_upgrade', venueId: 'v-1' },
      ]),
    );

    renderWithProviders();
    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.emitOpen();
      ws.emitMessage({ notificationTypes: [{ id: 3000, helper: 'venue_rebooter' }], success: 'Welcome!' });
    });

    // j-omitted is absent; j-omitted gets an invalid status once, j-partial completes with failedCount > 0, j-fail-first fails
    act(() => {
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [
          { jobId: 'j-partial', operation: 'venue_reboot', venueId: 'v-1', status: 'completed', succeededCount: 1, failedCount: 1, pendingCount: 0 },
          { jobId: 'j-omitted', operation: 'venue_upgrade', venueId: 'v-1', status: 'bogus_status', succeededCount: 0, failedCount: 0, pendingCount: 1 },
          { jobId: 'j-fail-first', operation: 'venue_upgrade', venueId: 'v-1', status: 'failed', succeededCount: 0, failedCount: 1, pendingCount: 1 },
        ],
      });
    });

    expect(screen.getByText('Venue Device Reboot Completed')).toBeTruthy();
    expect(screen.getByText('Succeeded: 1, Failed: 1')).toBeTruthy();
    expect(screen.getByText('Venue Firmware Upgrade Failed')).toBeTruthy();

    // Omitted / malformed jobs stay in active sync
    const remainingIds = useProvisioningStore.getState().activeJobs.map((j) => j.jobId);
    expect(remainingIds).toEqual(['j-omitted', 'j-fast']);
    expect(useProvisioningStore.getState().jobStates['j-omitted']).toBeUndefined();

    // Cannot regress or switch terminal states (completed -> running/failed, failed -> completed)
    act(() => {
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [
          { jobId: 'j-partial', operation: 'venue_reboot', venueId: 'v-1', status: 'running', succeededCount: 0, failedCount: 0, pendingCount: 2 },
          { jobId: 'j-partial', operation: 'venue_reboot', venueId: 'v-1', status: 'failed', succeededCount: 0, failedCount: 2, pendingCount: 0 },
          { jobId: 'j-fail-first', operation: 'venue_upgrade', venueId: 'v-1', status: 'completed', succeededCount: 2, failedCount: 0, pendingCount: 0 },
        ],
      });
    });
    expect(useProvisioningStore.getState().jobStates['j-partial']).toBe('completed');
    expect(useProvisioningStore.getState().jobStates['j-fail-first']).toBe('failed');

    // Fast-path notification after failed must NOT overwrite failed; fast-path on j-fast deduplicates subsequent sync
    act(() => {
      ws.emitMessage({
        notification: {
          notification_id: 1,
          type: 'venue_rebooter',
          type_id: 3000,
          content: {
            title: 'Fast Fail Blocked',
            details: 'ignored',
            jobId: 'j-fail-first',
            success: ['sn1'],
            warning: [],
            error: [],
            timeStamp: 1,
          },
        },
      });
      ws.emitMessage({
        notification: {
          notification_id: 2,
          type: 'venue_rebooter',
          type_id: 3000,
          content: {
            title: 'Fast Reboot Done',
            details: 'done',
            jobId: 'j-fast',
            success: ['sn1'],
            warning: [],
            error: [],
            timeStamp: 1,
          },
        },
      });
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [
          { jobId: 'j-fast', operation: 'venue_reboot', venueId: 'v-1', status: 'completed', succeededCount: 1, failedCount: 0, pendingCount: 0 },
        ],
      });
    });
    expect(screen.queryByText('Fast Fail Blocked')).toBeNull();
    expect(useProvisioningStore.getState().jobStates['j-fail-first']).toBe('failed');
    expect(screen.getAllByText('Fast Reboot Done')).toHaveLength(1);
    expect(screen.getAllByText('Venue Device Reboot Completed')).toHaveLength(1);
  });

  it('keeps malformed terminal entries (missing/negative counts, bad operation, empty venueId) tracked without notifications', () => {
    localStorage.setItem(
      'owprov.activeVenueJobs.user-1',
      JSON.stringify([
        { jobId: 'j-missing-counts', type: 'venue_reboot', venueId: 'v-1' },
        { jobId: 'j-neg-count', type: 'venue_reboot', venueId: 'v-1' },
        { jobId: 'j-bad-op', type: 'venue_config_update', venueId: 'v-1' },
        { jobId: 'j-empty-venue', type: 'venue_upgrade', venueId: 'v-1' },
      ]),
    );

    renderWithProviders();
    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.emitOpen();
      ws.emitMessage({ notificationTypes: [{ id: 3000, helper: 'venue_rebooter' }], success: 'Welcome!' });
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [
          { jobId: 'j-missing-counts', status: 'completed' },
          { jobId: 'j-neg-count', operation: 'venue_reboot', venueId: 'v-1', status: 'completed', succeededCount: -1, failedCount: 0, pendingCount: 0 },
          { jobId: 'j-bad-op', operation: 'venue_unknown', venueId: 'v-1', status: 'failed', succeededCount: 0, failedCount: 1, pendingCount: 0 },
          { jobId: 'j-empty-venue', operation: 'venue_upgrade', venueId: '', status: 'completed', succeededCount: 1, failedCount: 0, pendingCount: 0 },
        ],
      });
    });

    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual([
      'j-missing-counts',
      'j-neg-count',
      'j-bad-op',
      'j-empty-venue',
    ]);
    expect(useProvisioningStore.getState().jobStates).toEqual({});
    expect(useProvisioningStore.getState().terminalShown).toEqual({});
    expect(screen.queryByText(/Completed|Failed/)).toBeNull();
  });

  it('preserves localStorage on logout while clearing runtime user state and isolates switched accounts', () => {
    seedStoredJobs('user-1', [{ jobId: 'j-u1', type: 'venue_reboot', venueId: 'v-1' }]);
    seedStoredJobs('user-2', [{ jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' }]);

    const { rerender, queryClient } = renderWithProviders();
    const ws = MockWebSocket.instances[0];
    authenticateSocket(ws);
    emitStatus(ws, [{ jobId: 'j-u1', operation: 'venue_reboot', venueId: 'v-1', status: 'running', succeededCount: 0, failedCount: 0, pendingCount: 1 }]);
    expect(useProvisioningStore.getState().jobStates['j-u1']).toBe('running');

    // Simulate logout -> user unloaded
    switchAuth(rerender, queryClient, { user: undefined, isUserLoaded: false });
    expect(useProvisioningStore.getState().activeJobs).toEqual([]);
    expect(useProvisioningStore.getState().jobStates).toEqual({});
    expect(useProvisioningStore.getState().terminalShown).toEqual({});
    expect(localStorage.getItem('owprov.activeVenueJobs.user-1')).not.toBeNull();

    // Login as user-2 -> sees only user-2 jobs
    switchAuth(rerender, queryClient, { user: { id: 'user-2', email: 'u2@example.com' }, isUserLoaded: true });
    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual(['j-u2']);
    expect(useProvisioningStore.getState().jobStates['j-u1']).toBeUndefined();
  });

  it('ignores delayed venue API mutation responses for a previous user without overwriting active user tracking or showing a toast', async () => {
    seedStoredJobs('user-2', [{ jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' }]);

    let resolvePut!: (val: { data: { jobId: string; serialNumbers: string[] } }) => void;
    mockedPut.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePut = resolve;
        }),
    );

    const RebootStarter = () => {
      const { mutate } = useRebootVenueDevices({ id: 'venue-1' });
      return (
        <button type="button" onClick={() => mutate()}>
          start-reboot
        </button>
      );
    };

    const { rerender, queryClient } = renderWithProviders(<RebootStarter />);
    expect(useProvisioningStore.getState().activeJobsUserId).toBe('user-1');

    await act(async () => {
      screen.getByText('start-reboot').click();
      await Promise.resolve();
    });
    expect(mockedPut).toHaveBeenCalledTimes(1);

    // Switch to user-2 while user-1's mutation is still in flight
    switchAuth(rerender, queryClient, { user: { id: 'user-2', email: 'u2@example.com' }, token: 'token-u2' }, <RebootStarter />);
    expect(useProvisioningStore.getState().activeJobsUserId).toBe('user-2');

    await act(async () => {
      resolvePut({ data: { jobId: 'j-late-u1', serialNumbers: ['sn1'] } });
      await Promise.resolve();
    });

    expect(useProvisioningStore.getState().activeJobsUserId).toBe('user-2');
    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual(['j-u2']);
    expect(useProvisioningStore.getState().jobStates['j-late-u1']).toBeUndefined();
    expect(screen.queryByText(/successfully_reboot_devices/)).toBeNull();
    const user1Stored = JSON.parse(localStorage.getItem('owprov.activeVenueJobs.user-1') ?? '[]');
    expect(user1Stored.map((j: { jobId: string }) => j.jobId)).toEqual(['j-late-u1']);
  });

  it('prevents A reconnect timer from hijacking B session and ignores captured original A callbacks on direct A -> B switch', () => {
    seedStoredJobs('user-1', [{ jobId: 'j-u1', type: 'venue_reboot', venueId: 'v-1' }]);
    seedStoredJobs('user-2', [{ jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' }]);

    const { rerender, queryClient } = renderWithProviders();
    expect(MockWebSocket.instances).toHaveLength(1);
    const wsA = MockWebSocket.instances[0];
    const origOpenA = wsA.onopen;
    const origCloseA = wsA.onclose;
    const origMsgListenersA = wsA.getMessageListeners();
    expect(origMsgListenersA.length).toBeGreaterThan(0);

    act(() => {
      wsA.emitOpen();
      wsA.emitClose(); // Schedules 3s reconnect for A
    });
    expect(vi.getTimerCount()).toBe(1);

    // Direct A -> B switch while isUserLoaded stays true cancels A's reconnect timer
    switchAuth(rerender, queryClient, { user: { id: 'user-2', email: 'u2@example.com' }, token: 'token-u2' });

    expect(vi.getTimerCount()).toBe(0);
    expect(MockWebSocket.instances).toHaveLength(2);
    const wsB = MockWebSocket.instances[1];
    expect(wsA.readyState).toBe(MockWebSocket.CLOSED);

    // Open B, confirm NO job IDs are sent before B's own welcome
    act(() => {
      wsB.emitOpen();
    });
    expect(wsB.sent).toEqual(['token:token-u2']);
    expect(useProvisioningStore.getState().isWebSocketAuthenticated).toBe(false);

    // Invoke captured original A callbacks BEFORE B's welcome: A's stale welcome must NOT authenticate B
    const emitViaCapturedA = (payload: unknown) => {
      const ev = { data: JSON.stringify(payload) } as MessageEvent<string>;
      for (const cb of origMsgListenersA) cb(ev);
    };
    act(() => {
      origOpenA?.();
      emitViaCapturedA({ notificationTypes: [{ id: 3000, helper: 'venue_rebooter' }], success: 'Welcome!' });
      emitViaCapturedA({
        type: 'venue_job_status',
        jobs: [{ jobId: 'j-u1', operation: 'venue_reboot', venueId: 'v-1', status: 'completed', succeededCount: 1, failedCount: 0, pendingCount: 0 }],
      });
      emitViaCapturedA({
        notification: {
          notification_id: 99,
          type: 'venue_rebooter',
          type_id: 3000,
          content: { title: 'Late A Notification', details: 'ignored', jobId: 'j-u1', success: ['sn1'], warning: [], error: [], timeStamp: 1 },
        },
      });
      origCloseA?.();
    });

    expect(useProvisioningStore.getState().webSocket).toBe(wsB);
    expect(useProvisioningStore.getState().isWebSocketOpen).toBe(true);
    expect(useProvisioningStore.getState().isWebSocketAuthenticated).toBe(false);
    expect(wsB.sent).toEqual(['token:token-u2']);
    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual(['j-u2']);
    expect(JSON.parse(localStorage.getItem('owprov.activeVenueJobs.user-2') ?? '[]')).toEqual([
      { jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' },
    ]);
    expect(screen.queryByText('Late A Notification')).toBeNull();
    expect(screen.queryByText('Venue Device Reboot Completed')).toBeNull();

    // Now B receives its own welcome BEFORE A's 3s deadline
    act(() => {
      wsB.emitMessage({ notificationTypes: [{ id: 1000, helper: 'venue_fw_upgrade' }], success: 'Welcome!' });
    });
    expect(useProvisioningStore.getState().isWebSocketAuthenticated).toBe(true);
    expect(wsB.sent).toHaveLength(2);
    expect(JSON.parse(wsB.sent[1])).toEqual({
      type: 'venue_job_status_sync',
      jobIds: ['j-u2'],
    });

    // Advance past 3s: A's timer must NOT fire or replace B's socket
    act(() => vi.advanceTimersByTime(5000));
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(useProvisioningStore.getState().webSocket).toBe(wsB);
  });

  it('cancels retries and sync on logout/unmount/empty token, restores A on re-login, and reconnects on visibility', () => {
    seedStoredJobs('user-1', [{ jobId: 'j-u1', type: 'venue_reboot', venueId: 'v-1' }]);

    const { rerender, unmount, queryClient } = renderWithProviders();
    const ws1 = MockWebSocket.instances[0];
    authenticateSocket(ws1);
    expect(ws1.sent).toHaveLength(2);

    // Refresh token -> keeps healthy ws1 open; legitimate disconnect schedules 1 retry & reconnects with latest token
    switchAuth(rerender, queryClient, { token: 'token-u1-refreshed' });
    expect(MockWebSocket.instances).toHaveLength(1);
    act(() => ws1.emitClose());
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(3000));
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1];
    authenticateSocket(ws2);
    expect(ws2.sent[0]).toBe('token:token-u1-refreshed');
    expect(JSON.parse(ws2.sent[1])).toEqual({ type: 'venue_job_status_sync', jobIds: ['j-u1'] });

    // Clear token while user profile remains loaded -> closes socket, cancels retries, preserves storage
    switchAuth(rerender, queryClient, { token: '' });
    expect(ws2.readyState).toBe(MockWebSocket.CLOSED);
    expect(useProvisioningStore.getState().webSocket).toBeUndefined();
    expect(useProvisioningStore.getState().isWebSocketAuthenticated).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(35000));
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(localStorage.getItem('owprov.activeVenueJobs.user-1')).not.toBeNull();

    // Restore token -> opens new socket and restores A's jobs
    switchAuth(rerender, queryClient, { token: 'token-u1-refreshed' });
    expect(MockWebSocket.instances).toHaveLength(3);
    const wsRestored = MockWebSocket.instances[2];

    // Disconnect then logout -> retry & sync timers cancelled (0 active timers), A's localStorage preserved
    act(() => wsRestored.emitClose());
    switchAuth(rerender, queryClient, { user: undefined, isUserLoaded: false });
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(35000));
    expect(MockWebSocket.instances).toHaveLength(3);
    expect(localStorage.getItem('owprov.activeVenueJobs.user-1')).not.toBeNull();

    // Sign back in as A -> restores A's jobs; visibility reconnects even when webSocket is undefined
    switchAuth(rerender, queryClient, { user: { id: 'user-1', email: 'u1@example.com' }, isUserLoaded: true });
    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual(['j-u1']);
    const ws3 = MockWebSocket.instances[3];
    act(() => {
      ws3.emitClose();
      useProvisioningStore.getState().stopWebSocket(); // webSocket is now undefined & timers cleared
    });
    expect(useProvisioningStore.getState().webSocket).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(MockWebSocket.instances).toHaveLength(5);
    const ws4 = MockWebSocket.instances[4];

    // Disconnect then unmount -> all timers cancelled (0 active timers)
    act(() => ws4.emitClose());
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(35000));
    expect(MockWebSocket.instances).toHaveLength(5);
  });

  it('ignores untracked job IDs in a mixed venue_job_status response', () => {
    seedStoredJobs('user-1', [{ jobId: 'j-tracked', type: 'venue_reboot', venueId: 'v-1' }]);

    renderWithProviders();
    const ws = MockWebSocket.instances[0];
    authenticateSocket(ws);
    emitStatus(ws, [
      { jobId: 'j-tracked', operation: 'venue_reboot', venueId: 'v-1', status: 'running', succeededCount: 1, failedCount: 0, pendingCount: 1 },
      { jobId: 'j-untracked', operation: 'venue_upgrade', venueId: 'v-9', status: 'completed', succeededCount: 3, failedCount: 0, pendingCount: 0 },
    ]);

    expect(useProvisioningStore.getState().jobStates).toEqual({ 'j-tracked': 'running' });
    expect(useProvisioningStore.getState().terminalShown).toEqual({});
    expect(screen.queryByText(/Completed|Failed/)).toBeNull();
  });

  it('prevents socket creation or reconnect with mismatched token while profile refresh is pending', () => {
    seedStoredJobs('user-1', [{ jobId: 'j-u1', type: 'venue_reboot', venueId: 'v-1' }]);
    seedStoredJobs('user-2', [{ jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' }]);

    const { rerender, queryClient } = renderWithProviders();
    const wsA = MockWebSocket.instances[0];
    act(() => {
      wsA.emitOpen();
      wsA.emitClose();
    });
    expect(vi.getTimerCount()).toBe(1);

    // Token changes to B's token while AuthProvider still holds A's profile (isUserLoaded=false during refetch)
    switchAuth(rerender, queryClient, { token: 'token-u2', isUserLoaded: false });

    expect(vi.getTimerCount()).toBe(0);
    expect(useProvisioningStore.getState().webSocket).toBeUndefined();
    expect(useProvisioningStore.getState().currentToken).toBe('');
    expect(useProvisioningStore.getState().currentTokenUserId).toBe('');
    act(() => vi.advanceTimersByTime(5000));
    expect(MockWebSocket.instances).toHaveLength(1);

    // Profile refresh completes for B -> B's socket opens and syncs only B's jobs
    switchAuth(rerender, queryClient, { user: { id: 'user-2', email: 'u2@example.com' }, isUserLoaded: true });

    expect(MockWebSocket.instances).toHaveLength(2);
    const wsB = MockWebSocket.instances[1];
    authenticateSocket(wsB, 'venue_fw_upgrade', 1000);
    expect(wsB.sent[0]).toBe('token:token-u2');
    expect(JSON.parse(wsB.sent[1])).toEqual({
      type: 'venue_job_status_sync',
      jobIds: ['j-u2'],
    });
  });
});

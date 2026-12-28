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

  emitMessage(payload: unknown) {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const cb of this.listeners.message ?? []) {
      cb(event);
    }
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
    activeJobsUserId: '',
    activeJobs: [],
    jobStates: {},
    terminalShown: {},
    lastSearchResults: [],
    errors: [],
  });
};

const renderWithProviders = (ui?: React.ReactNode) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: 0 }, mutations: { retry: 0 } },
  });
  return render(
    <ChakraProvider>
      <QueryClientProvider client={queryClient}>
        <ProvisioningSocketProvider>
          <div>{ui}</div>
        </ProvisioningSocketProvider>
      </QueryClientProvider>
    </ChakraProvider>,
  );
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
    localStorage.setItem(
      'owprov.activeVenueJobs.user-1',
      JSON.stringify([{ jobId: 'j-u1', type: 'venue_reboot', venueId: 'v-1' }]),
    );
    localStorage.setItem(
      'owprov.activeVenueJobs.user-2',
      JSON.stringify([{ jobId: 'j-u2', type: 'venue_upgrade', venueId: 'v-2' }]),
    );

    const { rerender } = renderWithProviders();
    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.emitOpen();
      ws.emitMessage({ notificationTypes: [{ id: 3000, helper: 'venue_rebooter' }], success: 'Welcome!' });
      ws.emitMessage({
        type: 'venue_job_status',
        jobs: [{ jobId: 'j-u1', operation: 'venue_reboot', venueId: 'v-1', status: 'running', succeededCount: 0, failedCount: 0, pendingCount: 1 }],
      });
    });
    expect(useProvisioningStore.getState().jobStates['j-u1']).toBe('running');

    // Simulate logout -> user unloaded
    mockAuthState.user = undefined;
    mockAuthState.isUserLoaded = false;
    rerender(
      <ChakraProvider>
        <QueryClientProvider client={new QueryClient()}>
          <ProvisioningSocketProvider>
            <div />
          </ProvisioningSocketProvider>
        </QueryClientProvider>
      </ChakraProvider>,
    );
    expect(useProvisioningStore.getState().activeJobs).toEqual([]);
    expect(useProvisioningStore.getState().jobStates).toEqual({});
    expect(useProvisioningStore.getState().terminalShown).toEqual({});
    expect(localStorage.getItem('owprov.activeVenueJobs.user-1')).not.toBeNull();

    // Login as user-2 -> sees only user-2 jobs
    mockAuthState.user = { id: 'user-2', email: 'u2@example.com' };
    mockAuthState.isUserLoaded = true;
    rerender(
      <ChakraProvider>
        <QueryClientProvider client={new QueryClient()}>
          <ProvisioningSocketProvider>
            <div />
          </ProvisioningSocketProvider>
        </QueryClientProvider>
      </ChakraProvider>,
    );
    expect(useProvisioningStore.getState().activeJobs.map((j) => j.jobId)).toEqual(['j-u2']);
    expect(useProvisioningStore.getState().jobStates['j-u1']).toBeUndefined();
  });
});

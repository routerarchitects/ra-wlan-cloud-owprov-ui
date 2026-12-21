import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, act, fireEvent, screen } from '@testing-library/react';
import { ChakraProvider } from '@chakra-ui/react';

vi.mock('utils/axiosInstances', () => ({
  secUrl: 'http://localhost/api/v1',
  axiosSec: {},
  axiosProv: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: 'http://localhost/api/v1', headers: { common: {} } },
  },
  axiosProvV2: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: 'http://localhost/api/v2', headers: { common: {} } },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'common.no_devices_found') return 'No Devices Found';
      if (key === 'common.search') return 'Search';
      return key;
    },
  }),
}));

import { axiosProv } from 'utils/axiosInstances';
import { useSerialNumberSearch } from 'hooks/Network/SerialNumberSearch';
import DeviceSearchBar from 'components/SearchBars/DeviceSearch';
import SubscriberDeviceSearch from 'components/SearchBars/SubscriberDeviceSearch';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  signal?: AbortSignal;
  params?: Record<string, string>;
};

const createDeferred = <T,>(config?: { signal?: AbortSignal; params?: Record<string, string> }): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, signal: config?.signal, params: config?.params };
};

const renderWithChakra = (ui: React.ReactElement) => render(<ChakraProvider>{ui}</ChakraProvider>);

describe('useSerialNumberSearch & SearchBar async regression tests', () => {
  const mockedGet = axiosProv.get as unknown as ReturnType<typeof vi.fn>;
  let pending: Deferred<{ data: { serialNumbers: string[] } }>[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    pending = [];
    mockedGet.mockImplementation((_url: string, config?: { signal?: AbortSignal; params?: Record<string, string> }) => {
      const deferred = createDeferred<{ data: { serialNumbers: string[] } }>(config);
      pending.push(deferred);
      return deferred.promise;
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const flushPromises = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('debounces for 300ms and sends only one request for the final value after rapid typing', async () => {
    const { result } = renderHook(() => useSerialNumberSearch());

    act(() => result.current.onInputChange('aa'));
    act(() => vi.advanceTimersByTime(299));
    expect(mockedGet).not.toHaveBeenCalled();

    act(() => result.current.onInputChange('aab'));
    act(() => vi.advanceTimersByTime(150));
    act(() => result.current.onInputChange('aabb'));
    act(() => vi.advanceTimersByTime(299));
    expect(mockedGet).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(pending[0].params).toEqual({ search: 'aabb' });
    expect('operatorId' in (pending[0].params ?? {})).toBe(false);
  });

  it('validates empty, 1-char, wildcard, invalid chars, and 30/31-char boundaries', () => {
    const { result } = renderHook(() => useSerialNumberSearch());

    for (const shortVal of ['', '*', 'a', '*a']) {
      act(() => result.current.onInputChange(shortVal));
      act(() => vi.advanceTimersByTime(350));
      expect(result.current.inputValue).toBe(shortVal);
    }
    expect(mockedGet).not.toHaveBeenCalled();

    // Invalid characters and invalid wildcard placement are ignored
    act(() => result.current.onInputChange('aa'));
    for (const invalidVal of ['aa-bb', 'aa*bb', '**aa', 'aazz']) {
      act(() => result.current.onInputChange(invalidVal));
      expect(result.current.inputValue).toBe('aa');
    }

    // Leading * suffix search
    act(() => result.current.onInputChange('*2233'));
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(pending[0].params).toEqual({ search: '*2233' });

    // 30 hex chars accepted; 31 hex chars rejected
    const hex30 = 'a'.repeat(30);
    const hex31 = 'a'.repeat(31);
    act(() => result.current.onInputChange(hex30));
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(pending[1].params).toEqual({ search: hex30 });

    act(() => result.current.onInputChange(hex31));
    expect(result.current.inputValue).toBe(hex30);
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(2);

    // * + 30 hex chars (31 total) accepted; * + 31 hex chars rejected
    const starHex30 = `*${hex30}`;
    const starHex31 = `*${hex31}`;
    act(() => result.current.onInputChange(starHex30));
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(3);
    expect(pending[2].params).toEqual({ search: starHex30 });

    act(() => result.current.onInputChange(starHex31));
    expect(result.current.inputValue).toBe(starHex30);
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(3);
  });

  it('omits operatorId for Inventory, sends operatorId for Operator, and skips empty operatorId', () => {
    const emptyOp = renderHook(() => useSerialNumberSearch({ operatorId: '' }));
    act(() => emptyOp.result.current.onInputChange('aabb'));
    act(() => vi.advanceTimersByTime(350));
    expect(mockedGet).not.toHaveBeenCalled();

    const opHook = renderHook(() => useSerialNumberSearch({ operatorId: 'op-1' }));
    act(() => opHook.result.current.onInputChange('aabb'));
    act(() => vi.advanceTimersByTime(300));
    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(pending[0].params).toEqual({ search: 'aabb', operatorId: 'op-1' });
  });

  it('handles Operator A -> B switch while pending and after visible, ignoring late A response', async () => {
    const Probe = ({ operatorId }: { operatorId: string }) => {
      const state = useSerialNumberSearch({ operatorId });
      return (
        <div>
          <button type="button" onClick={() => state.onInputChange('aabb')}>
            type
          </button>
          <span data-testid="results">{state.results.join(',')}</span>
        </div>
      );
    };

    const { rerender } = render(<Probe operatorId="op-a" />);
    fireEvent.click(screen.getByText('type'));
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(1);
    expect(pending[0].params).toEqual({ search: 'aabb', operatorId: 'op-a' });

    // Switch A -> B while A is still pending
    rerender(<Probe operatorId="op-b" />);
    expect(pending[0].signal?.aborted).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(2);
    expect(pending[1].params).toEqual({ search: 'aabb', operatorId: 'op-b' });

    // Resolve B, then obsolete A (even after abort) -> only B stays
    pending[1].resolve({ data: { serialNumbers: ['bbbb00000001'] } });
    await flushPromises();
    expect(screen.getByTestId('results').textContent).toBe('bbbb00000001');

    pending[0].resolve({ data: { serialNumbers: ['aaaa00000001'] } });
    await flushPromises();
    expect(screen.getByTestId('results').textContent).toBe('bbbb00000001');

    // Switch back to op-a after op-b options are visible -> op-b results are cleared
    rerender(<Probe operatorId="op-a" />);
    expect(screen.getByTestId('results').textContent).toBe('');
  });

  it('prevents reversed responses, clears timers/aborts on clear, reset, and unmount', async () => {
    const { result, unmount } = renderHook(() => useSerialNumberSearch());

    // Reversed response order for successive terms
    act(() => result.current.onInputChange('aabb'));
    act(() => vi.advanceTimersByTime(300));
    act(() => result.current.onInputChange('ccdd'));
    act(() => vi.advanceTimersByTime(300));
    expect(pending[0].signal?.aborted).toBe(true);

    pending[1].resolve({ data: { serialNumbers: ['ccdd00000001'] } });
    await flushPromises();
    expect(result.current.results).toEqual(['ccdd00000001']);

    // Resolve obsolete first promise even after abort
    pending[0].resolve({ data: { serialNumbers: ['aabb00000001'] } });
    await flushPromises();
    expect(result.current.results).toEqual(['ccdd00000001']);

    // Clearing input aborts active request and ignores late completion
    act(() => result.current.onInputChange('eeff'));
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(3);
    act(() => result.current.onInputChange(''));
    expect(pending[2].signal?.aborted).toBe(true);
    pending[2].resolve({ data: { serialNumbers: ['eeff00000001'] } });
    await flushPromises();
    expect(result.current.results).toEqual([]);

    // Reset clears pending timer before firing
    act(() => result.current.onInputChange('1122'));
    act(() => result.current.resetSearch());
    act(() => vi.advanceTimersByTime(350));
    expect(pending).toHaveLength(3);

    // Reset aborts an active request and ignores late completion
    act(() => result.current.onInputChange('5566'));
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(4);
    act(() => result.current.resetSearch());
    expect(pending[3].signal?.aborted).toBe(true);
    pending[3].resolve({ data: { serialNumbers: ['556600000001'] } });
    await flushPromises();
    expect(result.current.results).toEqual([]);

    // Unmount aborts active request and prevents late repopulation
    act(() => result.current.onInputChange('3344'));
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(5);
    unmount();
    expect(pending[4].signal?.aborted).toBe(true);
    pending[4].resolve({ data: { serialNumbers: ['334400000001'] } });
    await flushPromises();
  });

  it('exercises DeviceSearchBar selection/reset and empty/403/500/network/cancel responses', async () => {
    const onClick = vi.fn();
    renderWithChakra(<DeviceSearchBar onClick={onClick} />);
    const input = screen.getByRole('combobox');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'aabb' } });
    act(() => vi.advanceTimersByTime(300));
    expect(pending[0].params).toEqual({ search: 'aabb' });

    pending[0].resolve({ data: { serialNumbers: ['aabb00000001'] } });
    await flushPromises();
    fireEvent.click(screen.getByText('aabb00000001'));
    expect(onClick).toHaveBeenCalledWith('aabb00000001');
    expect((input as HTMLInputElement).value).toBe('');

    // 200 empty -> No Devices Found
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '9999' } });
    act(() => vi.advanceTimersByTime(300));
    pending[1].resolve({ data: { serialNumbers: [] } });
    await flushPromises();
    expect(screen.getByText('No Devices Found')).toBeTruthy();

    // 403, 500, network failure, and cancellation: verify no options are rendered
    // (distinct visible error vs. empty UI state will be asserted once F7 is addressed)
    for (const err of [
      Object.assign(new Error('Forbidden'), { response: { status: 403 } }),
      Object.assign(new Error('Server Error'), { response: { status: 500 } }),
      new Error('Network Error'),
      Object.assign(new Error('Canceled'), { name: 'CanceledError' }),
    ]) {
      fireEvent.change(input, { target: { value: 'aabb' } });
      act(() => vi.advanceTimersByTime(300));
      const req = pending[pending.length - 1];
      req.reject(err);
      await flushPromises();
      expect(screen.queryByRole('option')).toBeNull();
      expect(screen.queryByText('aabb00000001')).toBeNull();
      fireEvent.change(input, { target: { value: '' } });
    }
  });

  it('exercises SubscriberDeviceSearch switching op-a -> op-b and selecting only B with B ID', async () => {
    const onClick = vi.fn();
    const { rerender } = renderWithChakra(
      <SubscriberDeviceSearch operatorId="op-a" onClick={onClick} />,
    );
    const input = screen.getByRole('combobox');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'aabb' } });
    act(() => vi.advanceTimersByTime(300));
    pending[0].resolve({ data: { serialNumbers: ['aaaa00000001'] } });
    await flushPromises();
    expect(screen.getByText('aaaa00000001')).toBeTruthy();

    // Switch to op-b: A's option disappears immediately and is unselectable
    rerender(
      <ChakraProvider>
        <SubscriberDeviceSearch operatorId="op-b" onClick={onClick} />
      </ChakraProvider>,
    );
    expect(screen.queryByText('aaaa00000001')).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    expect(pending[1].params).toEqual({ search: 'aabb', operatorId: 'op-b' });

    pending[1].resolve({ data: { serialNumbers: ['bbbb00000001'] } });
    await flushPromises();
    expect(screen.queryByText('aaaa00000001')).toBeNull();
    fireEvent.click(screen.getByText('bbbb00000001'));
    expect(onClick).toHaveBeenCalledWith({ id: 'bbbb00000001', operatorId: 'op-b' });
  });

  it('exercises SubscriberDeviceSearch pending A -> switch to B -> resolve B then late A -> select B', async () => {
    const onClick = vi.fn();
    const { rerender } = renderWithChakra(
      <SubscriberDeviceSearch operatorId="op-a" onClick={onClick} />,
    );
    const input = screen.getByRole('combobox');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'aabb' } });
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(1);
    expect(pending[0].params).toEqual({ search: 'aabb', operatorId: 'op-a' });

    // Switch to op-b while op-a is still pending
    rerender(
      <ChakraProvider>
        <SubscriberDeviceSearch operatorId="op-b" onClick={onClick} />
      </ChakraProvider>,
    );
    expect(pending[0].signal?.aborted).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(pending).toHaveLength(2);
    expect(pending[1].params).toEqual({ search: 'aabb', operatorId: 'op-b' });

    // Resolve B, then settle the obsolete A promise afterward
    pending[1].resolve({ data: { serialNumbers: ['bbbb00000002'] } });
    await flushPromises();
    pending[0].resolve({ data: { serialNumbers: ['aaaa00000002'] } });
    await flushPromises();

    expect(screen.queryByText('aaaa00000002')).toBeNull();
    fireEvent.click(screen.getByText('bbbb00000002'));
    expect(onClick).toHaveBeenCalledWith({ id: 'bbbb00000002', operatorId: 'op-b' });
  });
});

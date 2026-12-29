import { v4 as uuid } from 'uuid';
import create from 'zustand';
import {
  ACCEPTED_VENUE_NOTIFICATION_TYPES,
  ProvisioningCommandResponse,
  ProvisioningSocketRawMessage,
  ProvisioningVenueNotificationMessage,
  SocketEventCallback,
  SocketWebSocketNotificationData,
  TrackedVenueJob,
  VenueJobParentStatus,
  VenueJobStatusItem,
  VenueJobStatusMessage,
} from './utils';
import { NotificationType } from 'models/Socket';
import { axiosProv } from 'utils/axiosInstances';

const ACTIVE_JOBS_STORAGE_PREFIX = 'owprov.activeVenueJobs.';
const TRACKABLE_JOB_TYPES = new Set(['venue_config_update', 'venue_reboot', 'venue_upgrade']);

const isValidJobStatus = (status: unknown): status is VenueJobParentStatus =>
  status === 'running' || status === 'completed' || status === 'failed';

const isValidDeviceCount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isValidJobStatusItem = (
  job: Partial<VenueJobStatusItem> | null | undefined,
): job is VenueJobStatusItem =>
  Boolean(
    job &&
      typeof job.jobId === 'string' &&
      job.jobId.length > 0 &&
      typeof job.operation === 'string' &&
      TRACKABLE_JOB_TYPES.has(job.operation) &&
      typeof job.venueId === 'string' &&
      job.venueId.length > 0 &&
      isValidJobStatus(job.status) &&
      isValidDeviceCount(job.succeededCount) &&
      isValidDeviceCount(job.failedCount) &&
      isValidDeviceCount(job.pendingCount),
  );

const isTerminalStatus = (status?: VenueJobParentStatus): status is 'completed' | 'failed' =>
  status === 'completed' || status === 'failed';

const readTrackedJobs = (userId: string): TrackedVenueJob[] => {
  if (!userId || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(`${ACTIVE_JOBS_STORAGE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TrackedVenueJob =>
        Boolean(
          item &&
            typeof item.jobId === 'string' &&
            item.jobId.length > 0 &&
            typeof item.type === 'string' &&
            TRACKABLE_JOB_TYPES.has(item.type) &&
            typeof item.venueId === 'string',
        ),
    );
  } catch {
    return [];
  }
};

const writeTrackedJobs = (userId: string, jobs: TrackedVenueJob[]) => {
  if (!userId || typeof localStorage === 'undefined') return;
  try {
    const key = `${ACTIVE_JOBS_STORAGE_PREFIX}${userId}`;
    if (jobs.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(jobs));
    }
  } catch {
    // Ignore storage quota/availability errors.
  }
};

export type ProvisioningWebSocketMessage =
  | {
      type: 'NOTIFICATION';
      data: SocketWebSocketNotificationData;
      timestamp: Date;
      id: string;
    }
  | {
      type: 'COMMAND';
      data: ProvisioningCommandResponse;
      timestamp: Date;
      id: string;
    }
  | {
      type: 'UNKNOWN';
      data: {
        type?: string;
        type_id?: number;
        [key: string]: unknown;
      };
      timestamp: Date;
      id: string;
    };

const parseRawWebSocketMessage = (
  message?: ProvisioningSocketRawMessage,
): SocketWebSocketNotificationData | undefined => {
  if (message && message.notification) {
    if (message.notification.type_id === 1) {
      return {
        type: 'LOG',
        log: message.notification.content,
      };
    }
    if (
      message.notification.type_id === 1000 ||
      message.notification.type_id === 2000 ||
      message.notification.type_id === 3000
    ) {
      return {
        type: 'NOTIFICATION',
        data: message.notification,
      };
    }
  } else if (message?.notificationTypes) {
    return {
      type: 'INITIAL_MESSAGE',
      message,
    };
  } else if (message?.response && message.command_response_id) {
    return {
      type: 'COMMAND',
      data: message as ProvisioningCommandResponse,
    };
  }
  return undefined;
};

export type ProvisioningStoreState = {
  availableLogTypes: NotificationType[];
  hiddenLogIds: number[];
  setHiddenLogIds: (logsToHide: number[]) => void;
  lastMessage?: ProvisioningWebSocketMessage;
  allMessages: ProvisioningWebSocketMessage[];
  addMessage: (
    rawMsg: ProvisioningSocketRawMessage,
    pushNotification: (notification: ProvisioningVenueNotificationMessage['notification']) => void,
    pushJobStatusNotification?: (job: VenueJobStatusItem) => void,
  ) => void;
  activeJobsUserId: string;
  activeJobs: TrackedVenueJob[];
  jobStates: Record<string, VenueJobParentStatus>;
  terminalShown: Record<string, VenueJobParentStatus>;
  loadTrackedJobsForUser: (userId: string) => void;
  trackVenueJob: (userId: string | undefined, job: TrackedVenueJob) => void;
  syncTrackedJobs: () => void;
  isWebSocketAuthenticated: boolean;
  socketUserId: string;
  socketSessionId: number;
  currentToken: string;
  currentTokenUserId: string;
  setAuthSession: (userId: string, token: string) => void;
  eventListeners: SocketEventCallback[];
  addEventListeners: (callback: SocketEventCallback[]) => void;
  webSocket?: WebSocket;
  send: (str: string) => void;
  startWebSocket: (token: string, tries?: number) => void;
  stopWebSocket: () => void;
  isWebSocketOpen: boolean;
  setWebSocketOpen: (isOpen: boolean) => void;
  lastSearchResults: string[];
  setLastSearchResults: (result: string[]) => void;
  errors: { str: string; timestamp: Date }[];
};

export const useProvisioningStore = create<ProvisioningStoreState>((set, get) => {
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const clearReconnectTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };
  const closeOwnedSocket = (ws?: WebSocket) => {
    if (ws) {
      ws.onopen = null;
      ws.onclose = null;
      ws.close();
    }
  };
  const isActiveSessionMatched = (s: ProvisioningStoreState) =>
    Boolean(s.activeJobsUserId && s.socketUserId === s.activeJobsUserId);
  const isSessionValid = (
    s: ProvisioningStoreState,
    sessionId: number,
    ownerUserId: string,
    ws?: WebSocket,
  ) =>
    s.socketSessionId === sessionId &&
    (!ws || s.webSocket === ws) &&
    Boolean(s.activeJobsUserId) &&
    s.activeJobsUserId === ownerUserId &&
    s.currentTokenUserId === ownerUserId &&
    Boolean(s.currentToken);

  return {
    availableLogTypes: [],
    hiddenLogIds: [],
    setHiddenLogIds: (logsToHide: number[]) => {
      get().send(JSON.stringify({ 'drop-notifications': logsToHide }));
      set(() => ({
        hiddenLogIds: logsToHide,
      }));
    },
    allMessages: [] as ProvisioningWebSocketMessage[],
    activeJobsUserId: '',
    activeJobs: [] as TrackedVenueJob[],
    jobStates: {} as Record<string, VenueJobParentStatus>,
    terminalShown: {} as Record<string, VenueJobParentStatus>,
    isWebSocketAuthenticated: false,
    socketUserId: '',
    socketSessionId: 0,
    currentToken: '',
    currentTokenUserId: '',
    setAuthSession: (userId: string, token: string) => {
      const { activeJobsUserId, socketUserId } = get();
      if (!userId || !token || userId !== activeJobsUserId || (socketUserId && socketUserId !== userId)) {
        set({ currentToken: '', currentTokenUserId: '' });
        if (!userId || !token) {
          get().stopWebSocket();
        }
        return;
      }
      set({ currentToken: token, currentTokenUserId: userId });
    },
    loadTrackedJobsForUser: (userId: string) => {
      if (!userId) {
        set({
          activeJobsUserId: '',
          activeJobs: [],
          jobStates: {},
          terminalShown: {},
          isWebSocketAuthenticated: false,
        });
        return;
      }
      const { activeJobsUserId, jobStates, terminalShown } = get();
      const userChanged = activeJobsUserId !== '' && activeJobsUserId !== userId;
      const nextStates = userChanged ? {} : jobStates;
      const nextShown = userChanged ? {} : terminalShown;
      const stored = readTrackedJobs(userId);
      const filtered = stored.filter((j) => !isTerminalStatus(nextStates[j.jobId]));
      if (filtered.length !== stored.length) {
        writeTrackedJobs(userId, filtered);
      }
      set({
        activeJobsUserId: userId,
        activeJobs: filtered,
        jobStates: nextStates,
        terminalShown: nextShown,
      });
    },
    trackVenueJob: (userId, job) => {
      if (!userId || !job.jobId) return;
      const { activeJobsUserId, activeJobs, jobStates } = get();
      if (isTerminalStatus(activeJobsUserId === userId ? jobStates[job.jobId] : undefined)) return;

      const currentJobs = activeJobsUserId === userId ? activeJobs : readTrackedJobs(userId);
      if (currentJobs.some((existing) => existing.jobId === job.jobId)) return;

      const nextActiveJobs = [...currentJobs, job];
      writeTrackedJobs(userId, nextActiveJobs);
      if (activeJobsUserId === userId) {
        set({
          activeJobs: nextActiveJobs,
          jobStates: { ...jobStates, [job.jobId]: 'running' },
        });
      }
    },
    syncTrackedJobs: () => {
      const state = get();
      const { webSocket, isWebSocketOpen, isWebSocketAuthenticated, activeJobs } = state;
      if (
        !webSocket ||
        !isWebSocketOpen ||
        !isWebSocketAuthenticated ||
        !isActiveSessionMatched(state) ||
        webSocket.readyState !== WebSocket.OPEN ||
        activeJobs.length === 0
      ) {
        return;
      }
      const jobIds = activeJobs.map((j) => j.jobId);
      webSocket.send(JSON.stringify({ type: 'venue_job_status_sync', jobIds }));
    },
    addMessage: (rawMsg, pushNotification, pushJobStatusNotification) => {
      try {
        const syncMsg = rawMsg as Partial<VenueJobStatusMessage>;
        if (syncMsg?.type === 'venue_job_status' && Array.isArray(syncMsg.jobs)) {
          const state = get();
          if (!isActiveSessionMatched(state)) return;
          const { activeJobsUserId, activeJobs, jobStates, terminalShown } = state;
          const trackedIds = new Set(activeJobs.map((j) => j.jobId));
          const nextStates = { ...jobStates };
          const nextShown = { ...terminalShown };
          const terminalIds = new Set<string>();

          for (const job of syncMsg.jobs) {
            if (!isValidJobStatusItem(job) || !trackedIds.has(job.jobId)) continue;
            const prev = nextStates[job.jobId];
            if (isTerminalStatus(prev) && prev !== job.status) continue;

            nextStates[job.jobId] = job.status;
            if (isTerminalStatus(job.status)) {
              terminalIds.add(job.jobId);
              if (nextShown[job.jobId] !== job.status) {
                nextShown[job.jobId] = job.status;
                pushJobStatusNotification?.(job);
              }
            }
          }

          const nextActiveJobs = activeJobs.filter((j) => !terminalIds.has(j.jobId));
          if (activeJobsUserId && nextActiveJobs.length !== activeJobs.length) {
            writeTrackedJobs(activeJobsUserId, nextActiveJobs);
          }
          set({
            activeJobs: nextActiveJobs,
            jobStates: nextStates,
            terminalShown: nextShown,
          });
          return;
        }

        const msg = parseRawWebSocketMessage(rawMsg);
        if (msg) {
          // Handle notification-specific logic
          if (msg.type === 'INITIAL_MESSAGE') {
            if (!isActiveSessionMatched(get())) return undefined;
            set({
              isWebSocketAuthenticated: true,
              ...(msg.message.notificationTypes ? { availableLogTypes: msg.message.notificationTypes } : {}),
            });
          }
          // Venue notification types (1000/2000/3000) are emitted only after FinalizeDurableJob() completes the job.
          if (msg.type === 'NOTIFICATION' && ACCEPTED_VENUE_NOTIFICATION_TYPES.includes(msg.data.type_id)) {
            const jobId = msg.data.content?.jobId;
            if (!jobId) {
              pushNotification(msg.data);
            } else {
              const { activeJobsUserId, activeJobs, jobStates, terminalShown } = get();
              const prev = jobStates[jobId];
              if (!isTerminalStatus(prev) || prev === 'completed') {
                const alreadyShown = terminalShown[jobId] === 'completed';
                const nextActiveJobs = activeJobs.filter((j) => j.jobId !== jobId);
                if (activeJobsUserId && nextActiveJobs.length !== activeJobs.length) {
                  writeTrackedJobs(activeJobsUserId, nextActiveJobs);
                }
                set({
                  activeJobs: nextActiveJobs,
                  jobStates: { ...jobStates, [jobId]: 'completed' },
                  terminalShown: { ...terminalShown, [jobId]: 'completed' },
                });
                if (!alreadyShown) {
                  pushNotification(msg.data);
                }
              }
            }
          }
          // General handling
          const obj: ProvisioningWebSocketMessage =
            msg.type === 'COMMAND'
              ? {
                  type: 'COMMAND',
                  data: msg.data,
                  timestamp: new Date(),
                  id: uuid(),
                }
              : {
                  type: 'NOTIFICATION',
                  data: msg,
                  timestamp: msg.log?.timestamp ? new Date(msg.log.timestamp * 1000) : new Date(),
                  id: uuid(),
                };

          const eventsToFire = get().eventListeners.filter(({ type }) => type === msg.type);

          if (eventsToFire.length > 0) {
            for (const event of eventsToFire) {
              event.callback();
            }

            return set((state) => ({
              allMessages:
                state.allMessages.length <= 1000 ? [...state.allMessages, obj] : [...state.allMessages.slice(1), obj],
              lastMessage: obj,
              eventListeners: get().eventListeners.filter(
                ({ id }) => !eventsToFire.find(({ id: findId }) => findId === id),
              ),
            }));
          }

          return set((state) => ({
            allMessages:
              state.allMessages.length <= 1000 ? [...state.allMessages, obj] : [...state.allMessages.slice(1), obj],
            lastMessage: obj,
          }));
        }
        return undefined;
      } catch {
        // TODO - Add error message to socket logs
        return set((state) => ({
          errors: [...state.errors, { str: JSON.stringify(rawMsg), timestamp: new Date() }],
        }));
      }
    },
    eventListeners: [] as SocketEventCallback[],
    addEventListeners: (events: SocketEventCallback[]) =>
      set((state) => ({ eventListeners: [...state.eventListeners, ...events] })),
    isWebSocketOpen: false,
    setWebSocketOpen: (isOpen: boolean) => set({ isWebSocketOpen: isOpen }),
    send: (str: string) => {
      const ws = get().webSocket;
      if (ws) ws.send(str);
    },
    stopWebSocket: () => {
      clearReconnectTimer();
      const state = get();
      const ws = state.webSocket;
      set({
        socketSessionId: state.socketSessionId + 1,
        socketUserId: '',
        webSocket: undefined,
        isWebSocketOpen: false,
        isWebSocketAuthenticated: false,
      });
      closeOwnedSocket(ws);
    },
    startWebSocket: (token: string, tries = 0) => {
      clearReconnectTimer();
      const state = get();
      closeOwnedSocket(state.webSocket);

      const ownerUserId = state.activeJobsUserId;
      const nextSessionId = state.socketSessionId + 1;
      const newTries = tries + 1;
      if (
        tries > 10 ||
        !ownerUserId ||
        !token ||
        state.currentTokenUserId !== ownerUserId ||
        state.currentToken !== token
      ) {
        set({
          socketSessionId: nextSessionId,
          socketUserId: '',
          webSocket: undefined,
          isWebSocketOpen: false,
          isWebSocketAuthenticated: false,
        });
        return;
      }

      const ws = new WebSocket(
        `${
          axiosProv?.defaults?.baseURL ? axiosProv.defaults.baseURL.replace('https', 'wss').replace('http', 'ws') : ''
        }/ws`,
      );
      set({
        webSocket: ws,
        socketSessionId: nextSessionId,
        socketUserId: ownerUserId,
        isWebSocketOpen: false,
        isWebSocketAuthenticated: false,
      });

      ws.onopen = () => {
        const cur = get();
        if (!isSessionValid(cur, nextSessionId, ownerUserId, ws)) return;
        set({ isWebSocketOpen: true, isWebSocketAuthenticated: false });
        ws.send(`token:${cur.currentToken}`);
      };
      ws.onclose = () => {
        const cur = get();
        if (cur.socketSessionId !== nextSessionId || cur.webSocket !== ws) return;
        set({ webSocket: undefined, isWebSocketOpen: false, isWebSocketAuthenticated: false });
        if (!isSessionValid(cur, nextSessionId, ownerUserId)) return;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          const latest = get();
          if (!isSessionValid(latest, nextSessionId, ownerUserId)) return;
          latest.startWebSocket(latest.currentToken, newTries);
        }, 3000);
      };
    },
    lastSearchResults: [] as string[],
    setLastSearchResults: (results: string[]) => set({ lastSearchResults: results }),
    errors: [],
  };
});

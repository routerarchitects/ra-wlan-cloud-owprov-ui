import React, { useCallback, useEffect, useMemo } from 'react';
import useWebSocketNotification from './hooks/NotificationContent/useWebSocketNotification';
import { useProvisioningStore } from './useStore';
import { ProvisioningSocketRawMessage } from './utils';
import { useAuth } from 'contexts/AuthProvider';
import { axiosProv, axiosSec } from 'utils/axiosInstances';

export type ProvisioningSocketContextReturn = Record<string, unknown>;

const ProvisioningSocketContext = React.createContext<ProvisioningSocketContextReturn>({
  webSocket: undefined,
  isOpen: false,
});

export const ProvisioningSocketProvider = ({ children }: { children: React.ReactElement }) => {
  const { token, user, isUserLoaded } = useAuth();
  const { pushNotification, pushJobStatusNotification, modal } = useWebSocketNotification();
  const {
    addMessage,
    isOpen,
    isWebSocketAuthenticated,
    webSocket,
    onStartWebSocket,
    onStopWebSocket,
    setAuthSession,
    activeJobsUserId,
    socketUserId,
    activeJobs,
    loadTrackedJobsForUser,
    syncTrackedJobs,
  } = useProvisioningStore((state) => ({
    addMessage: state.addMessage,
    isOpen: state.isWebSocketOpen,
    isWebSocketAuthenticated: state.isWebSocketAuthenticated,
    webSocket: state.webSocket,
    onStartWebSocket: state.startWebSocket,
    onStopWebSocket: state.stopWebSocket,
    setAuthSession: state.setAuthSession,
    activeJobsUserId: state.activeJobsUserId,
    socketUserId: state.socketUserId,
    activeJobs: state.activeJobs,
    loadTrackedJobsForUser: state.loadTrackedJobsForUser,
    syncTrackedJobs: state.syncTrackedJobs,
  }));

  const onMessage = useCallback(
    (message: MessageEvent<string>) => {
      try {
        const data = JSON.parse(message.data) as ProvisioningSocketRawMessage | undefined;
        if (data) {
          addMessage(data, pushNotification, pushJobStatusNotification);
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
    [addMessage, pushNotification, pushJobStatusNotification],
  );

  const activeUserId = isUserLoaded && user?.id && token ? user.id : '';

  useEffect(() => {
    setAuthSession(activeUserId, token ?? '');
  }, [activeUserId, token, setAuthSession]);

  useEffect(() => {
    onStopWebSocket();
    loadTrackedJobsForUser(activeUserId);
    setAuthSession(activeUserId, token ?? '');
    if (activeUserId && token && axiosProv?.defaults?.baseURL !== axiosSec?.defaults?.baseURL) {
      onStartWebSocket(token);
    }
    return () => {
      onStopWebSocket();
    };
  }, [activeUserId, loadTrackedJobsForUser, setAuthSession, onStartWebSocket, onStopWebSocket]);

  // useEffect for generating global notifications
  useEffect(() => {
    if (!webSocket) return undefined;
    const listener = (message: MessageEvent<string>) => {
      if (useProvisioningStore.getState().webSocket !== webSocket) return;
      onMessage(message);
    };
    webSocket.addEventListener('message', listener);

    return () => {
      webSocket.removeEventListener('message', listener);
    };
  }, [webSocket, onMessage]);

  useEffect(() => {
    if (isOpen && isWebSocketAuthenticated && activeJobsUserId && socketUserId === activeJobsUserId) {
      syncTrackedJobs();
    }
  }, [isOpen, isWebSocketAuthenticated, activeJobsUserId, socketUserId, syncTrackedJobs]);

  const hasActiveJobs = activeJobs.length > 0;
  useEffect(() => {
    if (
      !isOpen ||
      !isWebSocketAuthenticated ||
      !activeJobsUserId ||
      socketUserId !== activeJobsUserId ||
      !hasActiveJobs
    ) {
      return undefined;
    }
    const timer = setInterval(() => {
      syncTrackedJobs();
    }, 30000);
    return () => clearInterval(timer);
  }, [isOpen, isWebSocketAuthenticated, activeJobsUserId, socketUserId, hasActiveJobs, syncTrackedJobs]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (
        document.visibilityState !== 'hidden' &&
        !isOpen &&
        activeUserId &&
        token &&
        axiosProv?.defaults?.baseURL !== axiosSec?.defaults?.baseURL
      ) {
        onStartWebSocket(token);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isOpen, activeUserId, token, onStartWebSocket]);

  const values: ProvisioningSocketContextReturn = useMemo(() => ({}), []);

  return (
    <ProvisioningSocketContext.Provider value={values}>
      <>
        {children}
        {modal}
      </>
    </ProvisioningSocketContext.Provider>
  );
};

export const useGlobalProvisioningSocket: () => ProvisioningSocketContextReturn = () =>
  React.useContext(ProvisioningSocketContext);

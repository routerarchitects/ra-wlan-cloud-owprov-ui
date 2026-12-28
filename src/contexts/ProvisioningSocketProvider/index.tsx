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
    activeJobsUserId,
    activeJobs,
    loadTrackedJobsForUser,
    syncTrackedJobs,
  } = useProvisioningStore((state) => ({
    addMessage: state.addMessage,
    isOpen: state.isWebSocketOpen,
    isWebSocketAuthenticated: state.isWebSocketAuthenticated,
    webSocket: state.webSocket,
    onStartWebSocket: state.startWebSocket,
    activeJobsUserId: state.activeJobsUserId,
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

  useEffect(() => {
    loadTrackedJobsForUser(isUserLoaded && user?.id ? user.id : '');
  }, [isUserLoaded, user?.id, loadTrackedJobsForUser]);

  // useEffect for created the WebSocket and 'storing' it in useRef
  useEffect(() => {
    if (isUserLoaded && axiosProv?.defaults?.baseURL !== axiosSec?.defaults?.baseURL) {
      onStartWebSocket(token ?? '');
    }

    const wsCurrent = webSocket;
    return () => wsCurrent?.close();
  }, [isUserLoaded]);

  // useEffect for generating global notifications
  useEffect(() => {
    if (webSocket) {
      webSocket.addEventListener('message', onMessage);
    }

    return () => {
      if (webSocket) webSocket.removeEventListener('message', onMessage);
    };
  }, [webSocket, onMessage]);

  useEffect(() => {
    if (isOpen && isWebSocketAuthenticated && activeJobsUserId) {
      syncTrackedJobs();
    }
  }, [isOpen, isWebSocketAuthenticated, activeJobsUserId, syncTrackedJobs]);

  const hasActiveJobs = activeJobs.length > 0;
  useEffect(() => {
    if (!isOpen || !isWebSocketAuthenticated || !hasActiveJobs) {
      return undefined;
    }
    const timer = setInterval(() => {
      syncTrackedJobs();
    }, 30000);
    return () => clearInterval(timer);
  }, [isOpen, isWebSocketAuthenticated, hasActiveJobs, syncTrackedJobs]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      let timeoutId;

      if (webSocket) {
        if (document.visibilityState === 'hidden') {
          /* timeoutId = setTimeout(() => {
            if (webSocket) webSocket.onclose = () => {};
            webSocket?.close();
            setIsOpen(false);
          }, 5000); */
        } else {
          // If tab is active again, verify if browser killed the WS
          clearTimeout(timeoutId);

          if (!isOpen && isUserLoaded && axiosProv?.defaults?.baseURL !== axiosSec?.defaults?.baseURL) {
            onStartWebSocket(token ?? '');
          }
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [webSocket, isOpen]);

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

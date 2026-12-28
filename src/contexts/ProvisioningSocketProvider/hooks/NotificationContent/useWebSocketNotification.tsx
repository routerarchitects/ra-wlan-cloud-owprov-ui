import React, { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertIcon,
  AlertTitle,
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalOverlay,
  useDisclosure,
  useToast,
  CloseButton as ChakraCloseButton,
  VStack,
  ModalHeader,
  Flex,
  Spacer,
  IconButton,
  Tooltip,
  useColorModeValue,
} from '@chakra-ui/react';
import { X } from '@phosphor-icons/react';
import { TOptions } from 'i18next';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { ProvisioningVenueNotificationMessage, VenueJobStatusItem } from '../../utils';
import NotificationContent from '.';

const VENUE_JOB_LABELS: Record<string, string> = {
  venue_config_update: 'Venue Configuration Update',
  venue_reboot: 'Venue Device Reboot',
  venue_upgrade: 'Venue Firmware Upgrade',
};

const getStatusFromNotification = (notification: ProvisioningVenueNotificationMessage['notification']) => {
  let status: 'success' | 'warning' | 'error' = 'success';
  if (notification.content.warning?.length > 0) status = 'warning';
  if (notification.content.error?.length > 0) status = 'error';

  return status;
};

const getNotificationDescription = (
  t: (key: string, options?: string | TOptions<Record<string, number>> | undefined) => string,
  notification: ProvisioningVenueNotificationMessage['notification'],
) => {
  if (notification.type_id === 1000 || notification.type_id === 2000 || notification.type_id === 3000) {
    return t('configurations.notification_details', {
      success: notification.content.success?.length ?? 0,
      warning: notification.content.warning?.length ?? 0,
      error: notification.content.error?.length ?? 0,
    });
  }
  return notification.content.details;
};

const useWebSocketNotification = () => {
  const { t } = useTranslation();
  const modalHeaderBg = useColorModeValue('blue.50', 'blue.700');
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [notif, setNotif] = useState<ProvisioningVenueNotificationMessage['notification'] | undefined>(undefined);
  const toast = useToast();

  const openDetails = useCallback(
    (newObj: ProvisioningVenueNotificationMessage['notification'], closeToast?: () => void) => {
      setNotif(newObj);
      if (closeToast) closeToast();
      onOpen();
    },
    [],
  );

  const pushNotification = useCallback((notification: ProvisioningVenueNotificationMessage['notification']) => {
    toast({
      id: uuid(),
      duration: 5000,
      isClosable: true,
      position: 'top-right',
      render: ({ onClose: closeToast }) => (
        <Alert variant="solid" status={getStatusFromNotification(notification)}>
          <AlertIcon />
          <VStack spacing={1} align="stretch">
            <AlertTitle>{notification.content.title}</AlertTitle>
            <AlertDescription>{getNotificationDescription(t, notification)}</AlertDescription>
            <Button size="sm" colorScheme="blue" onClick={() => openDetails(notification, closeToast)}>
              {t('common.view_details')}
            </Button>
          </VStack>
          <ChakraCloseButton alignSelf="flex-start" position="relative" right={-1} top={-1} onClick={closeToast} />
        </Alert>
      ),
    });
  }, []);

  const pushJobStatusNotification = useCallback(
    (job: VenueJobStatusItem) => {
      const label = VENUE_JOB_LABELS[job.operation] ?? 'Venue Operation';
      const isCompleted = job.status === 'completed';
      const status = isCompleted ? (job.failedCount > 0 ? 'warning' : 'success') : 'error';
      const title = `${label} ${isCompleted ? 'Completed' : 'Failed'}`;
      const description = isCompleted
        ? `Succeeded: ${job.succeededCount}, Failed: ${job.failedCount}`
        : `Succeeded: ${job.succeededCount}, Failed: ${job.failedCount}, Pending: ${job.pendingCount}`;

      toast({
        id: `venue-job-${job.jobId}-${job.status}`,
        title,
        description,
        status,
        duration: 5000,
        isClosable: true,
        position: 'top-right',
      });
    },
    [toast],
  );

  const modal = useMemo(
    () => (
      <Modal
        onClose={onClose}
        isOpen={isOpen}
        size={notif?.type === 'venue_fw_upgrade' ? 'sm' : 'xl'}
        scrollBehavior="inside"
      >
        <ModalOverlay />
        <ModalContent>
          <ModalHeader bg={modalHeaderBg}>
            <Flex alignItems="center" w="100%" px={1}>
              {notif?.content?.title ?? ''}
              <Spacer />
              <Tooltip label={t('common.close')}>
                <IconButton aria-label="close" colorScheme="gray" onClick={onClose} icon={<X size={20} />} />
              </Tooltip>
            </Flex>
          </ModalHeader>
          <ModalBody>
            <NotificationContent notification={notif} />
          </ModalBody>
        </ModalContent>
      </Modal>
    ),
    [notif, isOpen, modalHeaderBg],
  );

  const toReturn = useMemo(
    () => ({
      modal,
      pushNotification,
      pushJobStatusNotification,
    }),
    [modal, pushNotification, pushJobStatusNotification],
  );

  return toReturn;
};

export default useWebSocketNotification;

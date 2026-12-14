import React from 'react';
import CaptiveForm from './Captive';
import useFastField from 'hooks/useFastField';

  namePrefix: string;
};

const Captive = ({ editing, namePrefix }: Props) => {
  const { value, onChange } = useFastField({ name);

  const handleAuthModeChange = (e) => {
    if (e.target.value === 'radius') {
      onChange({
        'idle-timeout': 600,
        'session-timeout': 0,
        'auth-mode': 'radius',
        'auth-server': '',
        'auth-secret': '',
        'auth-port': 1812,
        'acct-port': 1813,
      });
    } else if (e.target.value === 'uam') {
      onChange({
        'walled-garden-fqdn': [],
        'idle-timeout': 600,
        'session-timeout': 0,
        'auth-mode': 'uam',
        'auth-server': '',
        'auth-secret': '',
        'auth-port': 1812,
        'acct-port': 1813,
        'mac-auth': false,
        'uam-port': 3990,
        'uam-server': '',
        nasid: '',
        'final-redirect-url': 'uam',
      });
    } else if (e.target.value === 'credentials') {
      onChange({
        'idle-timeout': 600,
        'session-timeout': 0,
        'auth-mode': 'credentials',
        credentials: [],
      });
    } else if (e.target.value === 'none') {
      onChange(undefined);
    } else {
      onChange({ 'idle-timeout': 600, 'session-timeout': 0, 'auth-mode': e.target.value });
    }
  };

  const mode = value?.['auth-mode'];

  return (
    <CaptiveForm
      isDisabled={!editing}
      namePrefix={namePrefix}
      authMode={mode}
      onAuthModeChange={handleAuthModeChange}
    />
  );
};

export default React.memo(Captive);

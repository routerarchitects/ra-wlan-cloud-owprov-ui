import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { axiosProv } from 'utils/axiosInstances';

export type UseSerialNumberSearchProps = {
  operatorId?: string;
};

type SerialNumberSearchResponse = {
  serialNumbers: string[];
};

const SEARCH_INPUT_REGEX = /^\*?[a-fA-F0-9]*$/;
const MIN_SEARCH_CHARS = 2;
const MAX_SEARCH_CHARS = 30;
const DEBOUNCE_MS = 300;

const getSearchCharCount = (value: string) => (value.startsWith('*') ? value.length - 1 : value.length);

export const useSerialNumberSearch = ({ operatorId }: UseSerialNumberSearchProps = {}) => {
  const [inputValue, setInputValue] = useState('');
  const [results, setResults] = useState<string[]>([]);
  const requestGenRef = useRef(0);
  const latestContextRef = useRef({ search: inputValue, operatorId });
  latestContextRef.current = { search: inputValue, operatorId };

  const onInputChange = useCallback(
    (value: string) => {
      if (!SEARCH_INPUT_REGEX.test(value) || getSearchCharCount(value) > MAX_SEARCH_CHARS) {
        return;
      }
      if (value !== inputValue) {
        requestGenRef.current += 1;
        latestContextRef.current = { search: value, operatorId };
        setInputValue(value);
        setResults([]);
      }
    },
    [inputValue, operatorId],
  );

  const resetSearch = useCallback(() => {
    requestGenRef.current += 1;
    latestContextRef.current = { search: '', operatorId };
    setInputValue('');
    setResults([]);
  }, [operatorId]);

  useEffect(() => {
    const requestGen = ++requestGenRef.current;
    setResults([]);

    if (getSearchCharCount(inputValue) < MIN_SEARCH_CHARS) {
      return undefined;
    }

    if (operatorId !== undefined && operatorId.length === 0) {
      return undefined;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      axiosProv
        .get<SerialNumberSearchResponse>('serialNumberSearch', {
          params: {
            search: inputValue,
            ...(operatorId !== undefined ? { operatorId } : {}),
          },
          signal: controller.signal,
        })
        .then(({ data }) => {
          if (
            requestGen === requestGenRef.current &&
            latestContextRef.current.search === inputValue &&
            latestContextRef.current.operatorId === operatorId
          ) {
            setResults(data.serialNumbers ?? []);
          }
        })
        .catch(() => {
          if (
            !controller.signal.aborted &&
            requestGen === requestGenRef.current &&
            latestContextRef.current.search === inputValue &&
            latestContextRef.current.operatorId === operatorId
          ) {
            setResults([]);
          }
        });
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [inputValue, operatorId]);

  return useMemo(
    () => ({ inputValue, results, onInputChange, resetSearch }),
    [inputValue, results, onInputChange, resetSearch],
  );
};

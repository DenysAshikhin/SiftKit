import { useEffect, useState } from 'react';
import type { ProjectionStatus } from '@siftkit/contracts';
import { requestProjectionMap } from '../api.ts';

export function useProjectionStatus(presetId: string | undefined, modelPath: string | null | undefined,
  disabled: boolean, pending: boolean) {
  const [status, setStatus] = useState<ProjectionStatus | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  function retry() {
    setError('');
    setStatus(null);
    setRevision(value => value + 1);
  }
  useEffect(() => {
    if (disabled || !modelPath || !presetId) return;
    const request = { presetId, modelPath, action: 'status' } as const;
    let stopped = false;
    async function refresh() {
      try {
        const next = await requestProjectionMap(request);
        if (stopped || (pending && next.state !== 'busy')) return;
        setError('');
        setStatus(next);
        if (next.state === 'busy') timer = setTimeout(refresh, 1500);
      } catch (cause) {
        if (stopped || pending) return;
        setStatus(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    let timer = setTimeout(refresh, pending ? 1000 : 250);
    return () => { stopped = true; clearTimeout(timer); };
  }, [presetId, modelPath, disabled, pending, revision]);
  return { status, setStatus, error, retry };
}

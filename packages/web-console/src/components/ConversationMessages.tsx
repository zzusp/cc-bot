import { useEffect, useState, type ComponentProps } from 'react';
import { ApiError } from '../api';
import { MessageList } from './Shared';

export function ConversationMessages({ accessError, accessUpdatedAt, ...props }: ComponentProps<typeof MessageList> & { accessError: Error | null; accessUpdatedAt: number | null }) {
  const revoked = accessError instanceof ApiError && [401, 403, 404].includes(accessError.status);
  const [denied, setDenied] = useState(false);
  useEffect(() => { if (revoked) setDenied(true); }, [revoked]);
  useEffect(() => { if (!accessError && accessUpdatedAt) setDenied(false); }, [accessUpdatedAt]);
  if (revoked || denied) return !accessError ? <p className="execution-empty">会话暂不可读，已隐藏消息。</p> : null;
  return <MessageList {...props} />;
}
